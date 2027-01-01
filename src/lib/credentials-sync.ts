/**
 * credentials-sync — heal OAuth refresh-token rotation desync between an
 * authmux account snapshot (`~/.claude-accounts/<name>/.credentials.json`)
 * and the cue runtimes (`~/.config/cue/runtime/<key>/claude/`, where `<key>` is
 * `<profile>` or, for an authmux account launch, `<profile>@<account>`).
 *
 * The problem
 * -----------
 * Anthropic's OAuth rotates the refresh token on every refresh. cue
 * materializes a separate `.credentials.json` per profile (so concurrent
 * sessions don't clobber each other's session state). When profile A
 * refreshes mid-session, the previous refresh token is revoked — meaning
 * every other profile's copy (and the source snapshot) now holds a dead
 * refresh token. Spinning up a new profile from that stale source forces
 * the user to re-login.
 *
 * The fix
 * -------
 * Before materialization, scan the source dir + every existing runtime
 * `<key>/claude/.credentials.json` (`<key>` = `<profile>` or `<profile>@<account>`)
 * belonging to the same `accountUuid`, pick the one with the highest `expiresAt`,
 * and copy it back to the source so the materializer's overlay step sees fresh
 * tokens.
 *
 * Pure surface — caller injects fs-rooted paths so this is testable without
 * touching `~/`.
 */

import { chmod, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

interface CredentialsBlob {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    scopes?: string[];
    /** The account the login belongs to; older clients leave it out. */
    accountUuid?: string;
    /** Set by cue on a copy whose owner was in doubt: the accounts it may belong to. */
    cueDoubt?: string[];
  };
}

interface ClaudeJsonBlob {
  oauthAccount?: {
    accountUuid?: string;
    emailAddress?: string;
  };
}

export interface FreshestCandidate {
  path: string;
  expiresAt: number;
  refreshToken: string;
  accountUuid: string | undefined;
}

/**
 * `.claude.json` runs to hundreds of KB and one launch asks for the same dirs
 * several times, so keep the parsed uuid until the file itself changes.
 */
const accountUuidCache = new Map<string, { version: string; uuid: string | undefined }>();

/** Cached `oauthAccount.accountUuid` of one file. Synchronous: exit handlers cannot await. */
export function identityAt(path: string): string | undefined {
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    const version = `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    let cached = accountUuidCache.get(path);
    if (cached?.version !== version) {
      const uuid = (JSON.parse(readFileSync(path, "utf8")) as ClaudeJsonBlob)?.oauthAccount?.accountUuid;
      cached = { version, uuid };
      accountUuidCache.set(path, cached);
    }
    return cached.uuid || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The account the login in a dir names itself, whatever the files beside it say.
 * An emptied login names nobody: signing out proves no switch of accounts.
 */
export function loginOwner(dir: string): string | undefined {
  try {
    const blob = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")) as CredentialsBlob;
    return (hasLogin(dir) && blob?.claudeAiOauth?.accountUuid) || undefined;
  } catch {
    return undefined;
  }
}

/** The accounts a copied login may belong to, when it was in doubt; empty once it names its owner or is emptied. */
export function loginDoubt(dir: string): string[] {
  try {
    const login = (JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")) as CredentialsBlob)?.claudeAiOauth;
    return hasLogin(dir) && !login?.accountUuid && Array.isArray(login?.cueDoubt) ? login.cueDoubt : [];
  } catch {
    return [];
  }
}

/** True when a dir holds a login that can still be refreshed; `{}` or an emptied one is none. */
export function hasLogin(dir: string): boolean {
  try {
    const blob = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")) as CredentialsBlob;
    const token = blob?.claudeAiOauth?.refreshToken;
    return typeof token === "string" && token.trim().length > 0;
  } catch {
    return false;
  }
}

/** True when two dirs hold the same login: one is a copy of the other, whatever name either carries. */
export function sameLogin(dir: string, other: string): boolean {
  if (!hasLogin(dir) || !hasLogin(other)) return false;
  try {
    const [a, b] = [dir, other].map(
      (d) => (JSON.parse(readFileSync(join(d, ".credentials.json"), "utf8")) as CredentialsBlob).claudeAiOauth?.refreshToken,
    );
    return a === b;
  } catch {
    return false;
  }
}

/** The file a login path stands for: a link's target, also when nothing is there (yet). */
export function linkTarget(path: string): string {
  let target = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      target = resolve(realpathSync(dirname(target)), readlinkSync(target));
    } catch {
      break; // no link
    }
  }
  return target;
}

/**
 * True when `dir` holds a copy of doubtful owner and `sourceDir` has got a later login since.
 * The copy's expiry may be pulled forward by the stagger, so only a wider gap proves "later".
 */
export function isOutdatedCopy(dir: string, sourceDir: string): boolean {
  if (loginDoubt(dir).length === 0 || !hasLogin(sourceDir)) return false;
  try {
    const [copy, source] = [dir, sourceDir].map(
      (d) => (JSON.parse(readFileSync(join(d, ".credentials.json"), "utf8")) as CredentialsBlob).claudeAiOauth,
    );
    const later = (source?.expiresAt ?? 0) > (copy?.expiresAt ?? 0) + MAX_STAGGER_MS;
    return later && source?.refreshToken !== copy?.refreshToken;
  } catch {
    return false;
  }
}

/**
 * The text of the login file at `path`, to be written to another dir as `uuid`'s.
 * A login that names no account gets the name: only the files beside it say whose
 * it is, and those stay behind, so the target's files could claim it for another
 * account. `uuid` was decided earlier, so it is checked again around the read:
 * throws when the login is no longer that account's, e.g. after a new sign-in.
 */
export function loginCopy(path: string, uuid: string | undefined): string {
  const raw = readFileSync(path, "utf8");
  const now = resolveAccount(dirname(path));
  if (now.uuid !== uuid || now.doubt.length > 0 || readFileSync(path, "utf8") !== raw) {
    throw new Error("the login belongs to another account");
  }
  if (!uuid) return raw;
  const blob = JSON.parse(raw) as CredentialsBlob;
  if (!blob?.claudeAiOauth || blob.claudeAiOauth.accountUuid === uuid) return raw;
  blob.claudeAiOauth.accountUuid = uuid;
  return JSON.stringify(blob);
}

/** The home-root `~/.claude.json` when `dir` is the default `~/.claude`; any other folder has none. */
function homeRootFile(dir: string): string | undefined {
  const home = process.env.HOME || homedir();
  return resolve(dir) === resolve(home, ".claude") ? join(home, ".claude.json") : undefined;
}

/**
 * The `.claude.json` to copy for a config dir. The default `~/.claude` has a
 * second one, the home-root `~/.claude.json`, which Claude uses when
 * CLAUDE_CONFIG_DIR is not set. The one that names the login's account belongs
 * to the login; which was written last proves nothing, since any setting
 * rewrites it. Without that evidence the in-dir one wins when it names an account.
 * When both name the same account, the newer one has the current settings.
 */
export function claudeJsonFile(dir: string): string {
  const own = join(dir, ".claude.json");
  const root = homeRootFile(dir);
  if (!root) return own;
  const inDir = identityAt(own);
  const homeRoot = identityAt(root);
  const config = identityAt(join(dir, ".config.json"));
  if (config && homeRoot !== config) return own;
  if (inDir && inDir === homeRoot) return statSync(root).mtimeMs > statSync(own).mtimeMs ? root : own;
  const owner = loginOwner(dir) ?? config;
  // Alone it is still the one with the settings; its name then contradicts the login, and doubt strips it.
  if (owner && homeRoot && inDir !== owner) return homeRoot === owner || !existsSync(own) ? root : own;
  return inDir || !existsSync(root) ? own : root;
}

/**
 * Every account the files of a dir name. `~/.claude` can hold an old leftover
 * beside the home-root file; both count, unless `.config.json` settles it.
 */
function namedAccounts(dir: string): string[] {
  const config = identityAt(join(dir, ".config.json"));
  const inDir = identityAt(join(dir, ".claude.json"));
  const root = homeRootFile(dir);
  const homeRoot = root && identityAt(root);
  const names = config ? [config, homeRoot === config ? undefined : inDir] : [inDir, homeRoot];
  return [...new Set(names.filter((uuid): uuid is string => !!uuid))];
}

export interface ResolvedAccount {
  /** The account, when it is known. */
  uuid?: string;
  /** Only the file beside another `.claude` folder names it: it may be somebody else's. */
  hint?: boolean;
  /** The accounts it may be when the files and the login disagree; empty when there is no doubt. */
  doubt: string[];
}

/**
 * Whose login a config dir holds: known, unknown (no `uuid`) or in doubt. The
 * login may settle which of several names is right, but not contradict them all,
 * nor `.config.json`, which is the one Claude reads when it is there.
 * Synchronous: exit handlers cannot await.
 */
export function resolveAccount(dir: string): ResolvedAccount {
  const names = namedAccounts(dir);
  const owner = loginOwner(dir);
  if (owner) {
    const config = identityAt(join(dir, ".config.json"));
    const agrees = config ? owner === config : names.length === 0 || names.includes(owner);
    return agrees ? { uuid: owner, doubt: [] } : { doubt: [...new Set([owner, ...names])] };
  }
  const unsure = loginDoubt(dir);
  if (unsure.length > 0) return { doubt: [...new Set([...unsure, ...names])] };
  if (names.length > 1) return { doubt: names };
  if (names.length === 1) return { uuid: names[0], doubt: [] };
  const beside = basename(dir) === ".claude" ? identityAt(join(dirname(dir), ".claude.json")) : undefined;
  return beside ? { uuid: beside, hint: true, doubt: [] } : { doubt: [] };
}

/**
 * May a runtime's refreshed login be written back to its source? Not when either
 * side is in doubt, nor when a runtime that names no account would write to a
 * source that does: the source may have switched accounts since. A name that only
 * a file beside the source gives does not prove whose login is in there either, nor
 * does the lack of one: a named runtime leaves a nameless login alone. A first
 * sign-in in the runtime of a source without a login is let through.
 */
export function mayWriteBack(runtimeDir: string, sourceDir: string): boolean {
  const runtime = resolveAccount(runtimeDir);
  return runtime.doubt.length === 0 && mayTake(sourceDir, runtime.uuid);
}

/** The source's side of {@link mayWriteBack}: may it take a login of `account`? */
function mayTake(sourceDir: string, account: string | undefined): boolean {
  const source = resolveAccount(sourceDir);
  if (source.doubt.length > 0) return false;
  if (hasLogin(sourceDir) && (source.hint || (account && !source.uuid))) return false;
  if (!account) return !source.uuid || source.hint === true;
  return !source.uuid || source.uuid === account;
}

/**
 * Write a runtime's refreshed login back to its source when the session ends, only
 * when it is the later one: Anthropic rotates the refresh token on every refresh, so
 * a stale runtime would put a dead token over a live one. Synchronous: exit handlers
 * cannot await. `staged` runs between staging and the last look, for tests.
 */
export function writeBackOnExit(runtimeDir: string, sourceDir: string, staged?: () => void): boolean {
  const runtimeCreds = join(runtimeDir, ".credentials.json");
  const sourceCreds = join(sourceDir, ".credentials.json");
  // Taken before the check: a sign-in after it must not pass as the account checked.
  const account = resolveAccount(runtimeDir).uuid;
  // By the bytes that are written and their account, which `loginCopy` checks: the runtime may
  // be signed out or switched, or the source signed in, at any time.
  const mayReplace = (expiresAt: number): boolean => {
    let held = 0;
    try {
      const at = (JSON.parse(readFileSync(sourceCreds, "utf8")) as CredentialsBlob)?.claudeAiOauth?.expiresAt;
      if (typeof at === "number") held = at;
    } catch { /* no login there yet */ }
    return expiresAt > held && mayTake(sourceDir, account);
  };
  if (!existsSync(runtimeCreds) || !mayWriteBack(runtimeDir, sourceDir)) return false;
  const login = loginCopy(runtimeCreds, account);
  const expiresAt = loginExpiry(login);
  if (!mayReplace(expiresAt)) return false;
  // Whole or not at all: a killed exit must not leave half a login.
  // A linked login file stays a link: others may share the file behind it.
  const dest = linkTarget(sourceCreds);
  const tmp = `${dest}.cue-exit.${process.pid}`;
  try {
    writeFileSync(tmp, login, { mode: 0o600 });
    staged?.();
    // Another session may have signed in to the source, or published a later login, meanwhile.
    if (!mayReplace(expiresAt)) return false;
    renameSync(tmp, dest);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * The known account of a config dir, from {@link resolveAccount}. That also looks at the home-root `.claude.json` one level up
 * when `dir` is a `.claude` config dir.
 *
 * The fallback is load-bearing, not a nicety. With no CLAUDE_CONFIG_DIR set,
 * Claude Code keeps `oauthAccount` in `~/.claude.json` and leaves
 * `~/.claude/.claude.json` as a settings-only stub (`firstStartTime`,
 * `userID`, …). Reading only in-dir therefore reports the DEFAULT account as
 * "unknown" — and every heal in this module is gated on a known uuid, so all
 * three directions silently no-op for it: `syncFreshestToSource` returns no
 * candidates, `rescueRuntimeCredentials` never publishes to `~/.claude`, and
 * `pullFreshestToRuntime` never adopts from it. The runtimes then diverge into
 * one dead rotated token each, which is the exact desync this module exists to
 * fix. authmux account dirs and runtime dirs all carry identity in-dir, so the
 * `basename` gate keeps the fallback off them.
 *
 * Returns undefined when nothing names an account, or when the names disagree.
 */
async function readAccountUuid(dir: string): Promise<string | undefined> {
  // Doubt is "unknown", which keeps every sync direction from moving the tokens. So is a
  // hint: the file beside a `project/.claude` may be about somebody else's login.
  const { uuid, hint } = resolveAccount(dir);
  return hint ? undefined : uuid;
}

/**
 * Read `<dir>/.credentials.json` and return the fields we care about.
 * Returns undefined if the file is missing or unparseable.
 */
async function readCredentials(dir: string): Promise<FreshestCandidate | undefined> {
  const path = join(dir, ".credentials.json");
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as CredentialsBlob;
    const oauth = parsed?.claudeAiOauth;
    if (!oauth) return undefined;
    return {
      path,
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : 0,
      refreshToken: typeof oauth.refreshToken === "string" ? oauth.refreshToken : "",
      accountUuid: await readAccountUuid(dir),
    };
  } catch {
    return undefined;
  }
}

/**
 * Expiry staggering — stop concurrent sessions from racing for one rotation.
 *
 * Every copy of a credential blob carries the same `expiresAt`, so N sessions
 * reach expiry in the same instant, all present the same refresh token, and
 * Anthropic honours exactly one. The rest hold a revoked token and land on a
 * login prompt. Polling faster narrows that window but cannot close it — cue
 * does not perform the refresh, so it has no point at which to serialize the
 * callers (see `nextReconcileDelayMs`).
 *
 * What cue *can* control is when each session believes its token expires. Every
 * copy cue writes into a runtime gets its expiry pulled forward by a
 * deterministic per-runtime offset, so the runtimes reach their apparent expiry
 * minutes apart instead of together. The earliest one refreshes alone and
 * publishes; `reconcileCredentials` hands the new blob to the others well
 * before their own (later) deadline, so they never attempt a rotation of their
 * own. A simultaneous collision becomes a sequenced handoff.
 *
 * Under-reporting is the safe direction: the access token is still valid, so an
 * early refresh is an ordinary rotation. Over-reporting would hand a session a
 * dead token and is never done.
 *
 * The offset is a pure function of the runtime path, so re-writing an unchanged
 * blob is byte-identical and the same runtime keeps its slot across launches.
 */
const STAGGER_STEP_MS = 2 * 60_000;
const STAGGER_BUCKETS = 8;

/** The widest an expiry is pulled forward. */
export const MAX_STAGGER_MS = (STAGGER_BUCKETS - 1) * STAGGER_STEP_MS;

/** Never write an expiry this close to now. Claude Code refreshes a few minutes
 *  before expiry, so a copy that lands inside that lead rotates the token the
 *  moment it starts: a short `claude -p` launch then logs out every open window
 *  of the account (2026-12-23: four windows). Such a copy keeps the true expiry. */
const STAGGER_FLOOR_MS = 10 * 60_000;

/**
 * What a runtime's copy of `sourceExpiresAt` should read once staggered.
 *
 * Lets a writer tell "already holds this blob, correctly staggered" from
 * "holds this blob verbatim because an older cue wrote it" — the second still
 * needs rewriting, or a fleet that predates staggering keeps rotating in
 * lockstep until every token happens to turn over.
 */
export function expectedStaggeredExpiry(sourceExpiresAt: number, runtimeKey: string): number {
  return sourceExpiresAt - staggerOffsetFor(runtimeKey);
}

/** Deterministic bucket for a runtime, from its path. FNV-1a, 32-bit. */
export function staggerOffsetFor(runtimeKey: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < runtimeKey.length; i += 1) {
    hash ^= runtimeKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % STAGGER_BUCKETS) * STAGGER_STEP_MS;
}

/** The login in these bytes when it can still be refreshed. */
function usableLogin(raw: string): { refreshToken: string; expiresAt: number } | undefined {
  try {
    const login = (JSON.parse(raw) as CredentialsBlob)?.claudeAiOauth;
    if (typeof login?.refreshToken !== "string" || !login.refreshToken.trim()) return undefined;
    const { refreshToken, expiresAt } = login;
    return { refreshToken, expiresAt: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : 0 };
  } catch {
    return undefined;
  }
}

/** The login in a dir and the account that it names itself, when nothing there disagrees. */
export function namedLogin(dir: string): { refreshToken: string; uuid: string } | undefined {
  try {
    // Both from the same bytes: a sign-in in between must not pair one login with another's name.
    const raw = readFileSync(join(dir, ".credentials.json"), "utf8");
    const login = usableLogin(raw);
    const uuid = (JSON.parse(raw) as CredentialsBlob)?.claudeAiOauth?.accountUuid;
    return login && uuid && resolveAccount(dir).uuid === uuid ? { refreshToken: login.refreshToken, uuid } : undefined;
  } catch {
    return undefined;
  }
}

/** When the login in these bytes expires; 0 when it cannot be refreshed, so it is never the later one. */
export function loginExpiry(raw: string): number {
  return usableLogin(raw)?.expiresAt ?? 0;
}

/**
 * Copy a credentials blob into a runtime with its expiry staggered.
 *
 * Falls back to a verbatim copy whenever staggering cannot be applied safely —
 * unparseable JSON, no OAuth block, or a true expiry already so close that the
 * offset would land in the past. Authentication must never break because a
 * latency optimisation could not be applied.
 *
 * Writes tmp + atomic rename like every other writer here, so a concurrent
 * reader never observes a partial file.
 *
 * `account` is the one the caller chose this login for: throws when the source
 * holds another account's by now, or one in doubt or known only by a hint, when it
 * has no login any more or one older than the target's, and when the target is not
 * that account's.
 *
 * `known` is an earlier copy that names its account: when the source holds the very
 * same login without a name, the new copy keeps that one.
 */
export async function writeStaggeredCopy(
  sourcePath: string,
  targetPath: string,
  runtimeKey: string,
  now: number = Date.now(),
  account?: string,
  known?: { refreshToken: string; uuid: string },
): Promise<void> {
  const tmp = `${targetPath}.cue-stagger.${process.pid}`;
  try {
    let raw = await readFile(sourcePath, "utf8");
    let source = resolveAccount(dirname(sourcePath));
    // The name must be that of these very bytes: a sign-in in between changes both.
    let settled = false;
    for (let tries = 0; tries < 3 && !settled; tries++) {
      const again = await readFile(sourcePath, "utf8");
      settled = again === raw;
      if (!settled) {
        raw = again;
        source = resolveAccount(dirname(sourcePath));
      }
    }
    if (account && (!settled || source.hint || source.uuid !== account)) {
      throw new Error("the login belongs to another account");
    }
    const chosen = account ? usableLogin(raw) : undefined;
    if (account && !chosen) throw new Error("the source holds no login");
    let out = raw;
    try {
      const parsed = JSON.parse(raw) as CredentialsBlob;
      const trueExpiresAt = parsed?.claudeAiOauth?.expiresAt;
      if (typeof trueExpiresAt === "number" && trueExpiresAt > 0) {
        const staggered = trueExpiresAt - staggerOffsetFor(runtimeKey);
        if (staggered >= now + STAGGER_FLOOR_MS) {
          parsed.claudeAiOauth!.expiresAt = staggered;
          out = JSON.stringify(parsed);
        }
      }
      // The copy names its account, so it is not nameless without the files beside it.
      // In doubt it names none: the runtime lacks the files that contradict the login,
      // so a name there would look certain and sync would carry the login on. The doubt
      // goes along instead, or the copy would pass for one that nobody questioned.
      const login = parsed?.claudeAiOauth;
      const doubt = settled ? source.doubt : [...source.doubt, "unsettled"];
      const kept = doubt.length === 0 && known?.refreshToken === login?.refreshToken ? known?.uuid : undefined;
      const name = (settled && !source.hint ? source.uuid : undefined) ?? kept;
      if (login && (login.accountUuid !== name || login.cueDoubt || doubt.length > 0)) {
        delete login.accountUuid;
        delete login.cueDoubt;
        if (name) login.accountUuid = name;
        else if (doubt.length > 0) login.cueDoubt = doubt;
        out = JSON.stringify(parsed);
      }
    } catch { /* unparseable — ship the bytes through untouched */ }

    await writeFile(tmp, out, { mode: 0o600 });
    await chmod(tmp, 0o600);
    const held = account ? await readCredentials(dirname(targetPath)) : undefined;
    // The target may have signed in to another account since the caller looked. Last before
    // the swap, with no wait in between: a sign-in during the read above counts too.
    const target = resolveAccount(dirname(targetPath));
    if (account && (target.hint || target.uuid !== account)) {
      throw new Error("the target belongs to another account");
    }
    if (chosen && held?.refreshToken.trim() && held.refreshToken !== chosen.refreshToken && held.expiresAt >= chosen.expiresAt) {
      throw new Error("the target holds a later login");
    }
    await rename(tmp, targetPath);
  } catch (error) {
    try { await rm(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Walk `<runtimeRoot>/<key>/claude/` for every existing runtime entry (`<key>`
 * is `<profile>` or, for an authmux account launch, `<profile>@<account>`) and
 * collect candidates whose `accountUuid` matches `targetUuid`.
 *
 * Strictness rules (keep these — they prevent cross-account contamination):
 *   1. If `targetUuid` is known, the candidate's accountUuid MUST match it.
 *      A candidate with no `.claude.json` (undefined accountUuid) is skipped:
 *      its `.credentials.json` could be a symlink pointing back into a
 *      different account's source dir, and we have no way to verify it
 *      belongs to the target account.
 *   2. If `targetUuid` is unknown (the source dir has no `.claude.json` —
 *      e.g. a fresh, empty profile), we conservatively return [] rather
 *      than mixing tokens from random accounts. Caller falls back to source.
 */
async function collectRuntimeCandidates(
  runtimeRoot: string,
  targetUuid: string | undefined,
): Promise<FreshestCandidate[]> {
  if (!targetUuid) return [];

  let dirs: string[];
  try {
    dirs = await readdir(runtimeRoot);
  } catch {
    return [];
  }

  const results = await Promise.all(
    dirs.map(async (profile) => {
      const claudeDir = join(runtimeRoot, profile, "claude");
      try {
        const st = await stat(claudeDir);
        if (!st.isDirectory()) return null;
      } catch {
        return null;
      }
      const cand = await readCredentials(claudeDir);
      if (!cand) return null;
      if (cand.accountUuid !== targetUuid) return null;
      if (cand.refreshToken.length === 0) return null;
      return cand;
    }),
  );
  return results.filter((c): c is FreshestCandidate => c !== null);
}

/**
 * Find the freshest `.credentials.json` for the account anchored at
 * `sourceDir`. Looks in:
 *   - sourceDir itself
 *   - every `<runtimeRoot>/<profile>/claude/` whose `.claude.json` reports
 *     the same accountUuid as sourceDir
 *
 * Returns the candidate with the highest `expiresAt`, or undefined if no
 * usable candidates exist (no creds anywhere — caller falls back to source
 * which the materializer already handles).
 */
export async function findFreshestCredentials(
  sourceDir: string,
  runtimeRoot: string,
): Promise<FreshestCandidate | undefined> {
  const targetUuid = await readAccountUuid(sourceDir);
  const candidates: FreshestCandidate[] = [];

  const sourceCand = await readCredentials(sourceDir);
  if (sourceCand) candidates.push(sourceCand);

  const runtimeCands = await collectRuntimeCandidates(runtimeRoot, targetUuid);
  candidates.push(...runtimeCands);

  if (candidates.length === 0) return undefined;

  candidates.sort((a, b) => b.expiresAt - a.expiresAt);
  return candidates[0];
}

/**
 * If the freshest credential blob lives somewhere other than `sourceDir`,
 * copy it back to source so the next materialize step picks up live tokens.
 *
 * Returns:
 *   - { synced: true,  from } when source was healed
 *   - { synced: false } when source was already freshest (or no candidates)
 *
 * Failures are swallowed and reported as `synced: false` — this is a
 * best-effort heal. Materialization will still proceed.
 */
export async function syncFreshestToSource(
  sourceDir: string,
  runtimeRoot: string,
): Promise<{ synced: false } | { synced: true; from: string; expiresAt: number }> {
  const freshest = await findFreshestCredentials(sourceDir, runtimeRoot);
  if (!freshest) return { synced: false };

  const sourcePath = join(sourceDir, ".credentials.json");
  if (freshest.path === sourcePath) return { synced: false };

  // Only copy if the freshest candidate is *strictly* newer than source.
  // Equal expiresAt → keep source untouched (no benefit, avoids needless writes).
  const isNewer = async (expiresAt: number): Promise<boolean> =>
    expiresAt > ((await readCredentials(sourceDir))?.expiresAt ?? 0);
  if (!(await isNewer(freshest.expiresAt))) return { synced: false };

  // Write atomically (tmp + rename, same dir → same filesystem) so a crash or a
  // concurrent reader never observes a half-written credentials file. Mirrors
  // the tmp+rename pattern used by rescueRuntimeCredentials.
  const tmp = `${sourcePath}.cue-sync.${process.pid}`;
  try {
    // Judged by these bytes: the candidate may have been emptied or replaced since it was chosen.
    const login = loginCopy(freshest.path, freshest.accountUuid);
    const expiresAt = loginExpiry(login);
    await writeFile(tmp, login, { mode: 0o600 });
    // The source may have signed in to another account, or got a later login, since the look above.
    if (!(await isNewer(expiresAt)) || (await readAccountUuid(sourceDir)) !== freshest.accountUuid) {
      await rm(tmp, { force: true });
      return { synced: false };
    }
    await rename(tmp, sourcePath);
    return { synced: true, from: freshest.path, expiresAt };
  } catch {
    try { await rm(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    return { synced: false };
  }
}

/**
 * Copy the owning account's fresh credentials into every stale runtime for
 * that same account.
 *
 * This is intentionally stricter than launch-time materialization:
 *   - source must have a known accountUuid and a non-empty refresh token
 *   - runtime must have the same accountUuid in its `.claude.json`
 *   - copy only moves credentials forward by `expiresAt`
 *
 * `cue auth repair` uses this to fix dormant profile runtimes. Running
 * sessions still rely on `reconcileCredentials`, but updating stale on-disk
 * copies prevents a later direct/resumed launch from starting with a revoked
 * refresh token.
 */
export async function syncSourceToRuntimes(
  sourceDir: string,
  runtimeRoot: string,
): Promise<{ updated: string[]; failed: string[] }> {
  const source = await readCredentials(sourceDir);
  if (!source?.accountUuid || source.refreshToken.trim().length === 0) {
    return { updated: [], failed: [] };
  }

  let dirs: string[];
  try {
    dirs = await readdir(runtimeRoot);
  } catch {
    return { updated: [], failed: [] };
  }

  const updated: string[] = [];
  const failed: string[] = [];
  const sourcePath = join(sourceDir, ".credentials.json");

  for (const profile of dirs) {
    const claudeDir = join(runtimeRoot, profile, "claude");
    try {
      const st = await stat(claudeDir);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }

    try {
      if ((await readAccountUuid(claudeDir)) !== source.accountUuid) continue;
      // Two distinct reasons to leave a runtime alone, and expiry alone cannot
      // tell them apart once staggering is in play:
      //
      //   - it rotated on its own and holds a token this source has not seen —
      //     never clobber that;
      //   - it already holds this very token, sitting in its stagger slot.
      //
      // A runtime holding this token at the raw source expiry is neither: that
      // is a verbatim copy from a cue that predates staggering, and it must be
      // rewritten or the whole fleet keeps rotating in lockstep.
      const held = (c: { refreshToken: string; expiresAt: number } | undefined): "newer" | "settled" | "stale" => {
        if (!c) return "stale";
        if (c.refreshToken !== source.refreshToken) {
          return c.expiresAt >= source.expiresAt ? "newer" : "stale";
        }
        return c.expiresAt === expectedStaggeredExpiry(source.expiresAt, claudeDir) ? "settled" : "stale";
      };

      const current = await readCredentials(claudeDir);
      if (held(current) !== "stale") continue;

      const target = join(claudeDir, ".credentials.json");
      try {
        // Re-read: a session may have rotated in the gap above, and its token
        // must never be clobbered by the older source blob.
        if (held(await readCredentials(claudeDir)) !== "stale") continue;

        await writeStaggeredCopy(sourcePath, target, claudeDir, Date.now(), source.accountUuid);
        updated.push(target);
      } catch {
        // writeStaggeredCopy cleans up its own tmp file.
        failed.push(target);
      }
    } catch {
      failed.push(claudeDir);
    }
  }

  return { updated, failed };
}

/**
 * Adopt the owning account's credentials when they are fresher than this
 * runtime's — the mirror image of `rescueRuntimeCredentials`.
 *
 * Why a *running* session needs this: two concurrent sessions on different
 * profiles hold separate copies of one refresh token, and Anthropic rotates
 * that token on every refresh. The moment one refreshes, the other's copy is
 * revoked, and its next refresh drops the user into a login prompt mid-session.
 * The refresher publishes its new token to the account dir (that is
 * `rescueRuntimeCredentials`); this is how the other session hears about it.
 *
 * Symlinking the runtimes at one shared file would be the obvious fix and does
 * not work: Claude Code rewrites `.credentials.json` atomically (tmp → rename),
 * which replaces a symlink with a regular file on the first refresh. Observable
 * in any authmux runtime, where cue symlinks `.claude.json` and every one has
 * since become a plain file while its neighbours (`projects/`, `agents/`) are
 * still links.
 *
 * Only ever adopts from a dir claiming the same `accountUuid`, so alternating
 * accounts can't hand each other tokens. Atomic tmp+rename write, mirroring the
 * other writers here, so a concurrent reader never sees a partial file.
 */
export async function pullFreshestToRuntime(
  runtimeClaudeDir: string,
  accountDirs: string[],
): Promise<{ pulled: false; failed?: true } | { pulled: true; from: string; expiresAt: number }> {
  const mine = await readCredentials(runtimeClaudeDir);
  // No credentials, or no identity to match on — never guess which account a
  // runtime belongs to; adopting the wrong one pairs tokens with an identity
  // that doesn't own them.
  if (!mine?.accountUuid) return { pulled: false };

  let best: { path: string; expiresAt: number } | undefined;
  for (const dir of accountDirs) {
    if ((await readAccountUuid(dir)) !== mine.accountUuid) continue;
    const owner = await readCredentials(dir);
    if (!owner || owner.refreshToken.trim().length === 0) continue;
    if (owner.expiresAt <= mine.expiresAt) continue;
    // Our copy reports a staggered expiry, so the account dir always looks
    // newer even when it holds the very token we already have. Adopting it
    // would undo our stagger slot on every poll.
    if (owner.refreshToken === mine.refreshToken) continue;
    if (!best || owner.expiresAt > best.expiresAt) {
      best = { path: owner.path, expiresAt: owner.expiresAt };
    }
  }
  if (!best) return { pulled: false };

  const target = join(runtimeClaudeDir, ".credentials.json");
  try {
    await writeStaggeredCopy(best.path, target, runtimeClaudeDir, Date.now(), mine.accountUuid);
    return { pulled: true, from: best.path, expiresAt: best.expiresAt };
  } catch {
    return { pulled: false, failed: true };
  }
}

/**
 * Bring a live session's tokens and its account dir back into agreement, in
 * whichever direction is stale.
 *
 * Push first: if we hold the newest token, publish it before adopting anything,
 * so a sibling reconciler running at the same moment can only ever move tokens
 * forward. Both directions are gated on *strictly* newer `expiresAt`, so once
 * the pair agrees neither writes again — two reconcilers polling each other
 * settle instead of trading the file back and forth.
 */
export async function reconcileCredentials(
  runtimeClaudeDir: string,
  accountDirs: string[],
): Promise<{ pushed: string[]; pulled?: string; failed?: true }> {
  const pushed: string[] = [];
  const push = await shareRotation(runtimeClaudeDir, accountDirs);
  if (push.rescued) pushed.push(push.to);

  const pull = await pullFreshestToRuntime(runtimeClaudeDir, accountDirs);
  return {
    pushed,
    ...(pull.pulled ? { pulled: pull.from } : {}),
    ...(push.failed || (!pull.pulled && pull.failed) ? { failed: true } : {}),
  };
}

/**
 * Publish this runtime's rotated token to its account dir and, in the same
 * step, to every other runtime of that account.
 *
 * The others hold a token that the rotation has just revoked. Waiting for each
 * of them to poll leaves up to a minute in which one can present it and land on
 * a login prompt.
 */
export async function shareRotation(
  runtimeClaudeDir: string,
  accountDirs: string[],
): Promise<Awaited<ReturnType<typeof rescueRuntimeCredentials>>> {
  const result = await rescueRuntimeCredentials(runtimeClaudeDir, accountDirs);
  if (result.rescued) {
    // Two account dirs can hold one account. Fan out from the one with the latest
    // expiry: a rescued copy may carry this runtime's early expiry, and the others
    // would subtract their own offset from it again.
    const uuid = await readAccountUuid(runtimeClaudeDir);
    let owner: { dir: string; expiresAt: number } | undefined;
    for (const dir of accountDirs) {
      if ((await readAccountUuid(dir)) !== uuid) continue;
      const expiresAt = await readExpiresAt(dir);
      if (!owner || expiresAt > owner.expiresAt) owner = { dir, expiresAt };
    }
    // `<runtimeRoot>/<key>/claude`
    if (owner) await syncSourceToRuntimes(owner.dir, dirname(dirname(runtimeClaudeDir)));
  }
  return result;
}

/** Reconcile cadence away from a rotation. Token lifetimes are ~8h, so a
 *  minute of lag costs nothing for almost the whole session. */
export const RECONCILE_IDLE_MS = 60_000;

/** Cadence across the rotation window. See `nextReconcileDelayMs`. */
export const RECONCILE_ROTATION_MS = 5_000;

/** Start polling fast this long before expiry… A sibling's copy may expire up to
 *  MAX_STAGGER_MS before ours, and Claude Code refreshes it some minutes earlier
 *  still, so the lead has to cover both. */
const ROTATION_LEAD_MS = MAX_STAGGER_MS + 10 * 60_000;
/** …and drop back this long after it, by which point any session that was
 *  going to contend for the rotation already has. */
const ROTATION_TRAIL_MS = 30 * 60_000;

/**
 * How long to wait before the next reconcile, given this runtime's access-token
 * expiry.
 *
 * Every copy of a credential blob carries the SAME `expiresAt` — they are
 * copies — so concurrent sessions all reach expiry in the same instant and
 * refresh within moments of each other. Only the first rotation succeeds; the
 * rest present a refresh token Anthropic has already revoked and land on a
 * login prompt. A flat 60s poll cannot help there: the contended window is
 * seconds wide, so the winner's new token routinely arrives after the losers
 * have already tried.
 *
 * Polling fast across that window (and only there) shrinks the gap between the
 * winner publishing and the others adopting to ~5s, which is short enough that
 * a session which hasn't refreshed yet picks up the live token first and
 * rotates cleanly off it. Away from the window the cost of a fast poll buys
 * nothing, so it stays at a minute.
 *
 * This narrows the race; it cannot close it. cue does not perform the refresh —
 * Claude Code does, in-process — so there is no point at which cue can
 * serialize the two callers. A session that refreshes inside the same few
 * seconds as the winner still loses.
 */
export function nextReconcileDelayMs(expiresAt: number, now: number): number {
  if (expiresAt <= 0) return RECONCILE_IDLE_MS; // unknown expiry — no window to track
  const inWindow = now >= expiresAt - ROTATION_LEAD_MS && now <= expiresAt + ROTATION_TRAIL_MS;
  return inWindow ? RECONCILE_ROTATION_MS : RECONCILE_IDLE_MS;
}

/** Whether an account directory holds this login, or a newer one of the same account. */
export async function accountHasLogin(dir: string, accountDirs: string[]): Promise<boolean> {
  const login = await readCredentials(dir);
  if (!login?.accountUuid) return false;
  for (const account of accountDirs) {
    const owned = await readCredentials(account);
    if (owned?.accountUuid === login.accountUuid && owned.expiresAt >= login.expiresAt) return true;
  }
  return false;
}

/**
 * `claudeAiOauth.expiresAt` for the credentials in `dir`, or 0 when absent or
 * unreadable. Feeds `nextReconcileDelayMs`.
 */
export async function readExpiresAt(dir: string): Promise<number> {
  return (await readCredentials(dir))?.expiresAt ?? 0;
}

/**
 * Known Claude account dirs a runtime's credentials could belong to:
 * `~/.claude` plus every `~/.claude-accounts/<name>` (authmux's parallel
 * account convention — the CLAUDE_CONFIG_DIRs its claude-<name> aliases set).
 */
export async function listKnownAccountDirs(homeDir: string): Promise<string[]> {
  const dirs = [join(homeDir, ".claude")];
  const parallelRoot = join(homeDir, ".claude-accounts");
  try {
    for (const name of await readdir(parallelRoot)) {
      const p = join(parallelRoot, name);
      try {
        if ((await stat(p)).isDirectory()) dirs.push(p);
      } catch { /* unreadable entry — skip */ }
    }
  } catch { /* no parallel accounts */ }
  return dirs;
}

/**
 * Write a runtime's login-fresh credentials back to the account dir that
 * OWNS them (matched by accountUuid).
 *
 * Why this exists: `/login` inside a cue-launched session writes tokens into
 * the per-PROFILE runtime dir, not the account's CLAUDE_CONFIG_DIR. The heal
 * in `syncFreshestToSource` only runs at the next launch *of that same
 * account* — but runtimes are shared per profile, so when a DIFFERENT
 * account launches the profile first, the account-identity guard discards
 * the runtime's `.claude.json`/`.credentials.json`. Anthropic rotates the
 * refresh token on every refresh, so that discarded copy was the only live
 * token for the account: its source still holds a dead one → forced re-login
 * every time two accounts alternate on one profile. Calling this before
 * materialization (and after the session exits) returns the tokens home
 * before they can be destroyed.
 *
 * Strictness rules mirror `syncFreshestToSource`:
 *   - runtime must have a readable accountUuid and non-empty refreshToken
 *   - the owner dir's uuid must match exactly
 *   - copy only when the runtime's expiresAt is *strictly* newer
 *   - copy is tmp + atomic rename so a concurrent reader never sees a
 *     partial file
 */
export async function rescueRuntimeCredentials(
  runtimeClaudeDir: string,
  accountDirs: string[],
): Promise<({ rescued: false } | { rescued: true; to: string; expiresAt: number }) & { failed?: true }> {
  const cand = await readCredentials(runtimeClaudeDir);
  if (!cand || !cand.accountUuid || cand.refreshToken.trim().length === 0) return { rescued: false };

  const readOwnerExpiresAt = async (dir: string): Promise<number> => {
    try {
      const raw = await readFile(join(dir, ".credentials.json"), "utf8");
      const parsed = JSON.parse(raw) as CredentialsBlob;
      return parsed?.claudeAiOauth?.expiresAt ?? 0;
    } catch {
      return 0; // missing/corrupt — anything is better
    }
  };

  // Heal EVERY dir claiming this uuid, not just the first match — `~/.claude`
  // and an authmux account dir can both hold the same account, and stopping
  // at the first would leave the other with a dead rotated token.
  const rescuedTo: string[] = [];
  let failed: { failed?: true } = {};
  let rescuedExpiresAt = cand.expiresAt;
  for (const dir of accountDirs) {
    const ownerUuid = await readAccountUuid(dir);
    if (ownerUuid !== cand.accountUuid) continue;
    if (cand.expiresAt <= await readOwnerExpiresAt(dir)) continue;

    const dest = join(dir, ".credentials.json");
    const tmp = `${dest}.cue-rescue.${process.pid}`;
    try {
      // tmp lives next to dest so the rename is same-device atomic; the
      // cross-device step (runtime → account dir) is the write into tmp,
      // which a concurrent reader never sees.
      // Judged by these bytes: the runtime may have been signed out or changed since the look above.
      const login = loginCopy(cand.path, cand.accountUuid);
      const expiresAt = loginExpiry(login);
      await writeFile(tmp, login, { mode: 0o600 });
      // Re-check freshness and account right before the swap: the owning account may have
      // a LIVE session rotating tokens concurrently. A fresher token landing
      // between the check above and this rename must win. (A write inside
      // this final window can still lose — Claude Code's own writes are
      // atomic renames too, so the loser is a whole consistent file, and the
      // next launch's heal repairs it.)
      if (expiresAt <= await readOwnerExpiresAt(dir) || (await readAccountUuid(dir)) !== cand.accountUuid) {
        await rm(tmp, { force: true });
        continue;
      }
      await rename(tmp, dest);
      rescuedTo.push(dest);
      rescuedExpiresAt = expiresAt;
    } catch {
      // Best-effort per dir — keep trying the others.
      failed = { failed: true };
      try { await rm(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    }
  }

  if (rescuedTo.length === 0) return { rescued: false, ...failed };
  return { rescued: true, to: rescuedTo.join(", "), expiresAt: rescuedExpiresAt, ...failed };
}
