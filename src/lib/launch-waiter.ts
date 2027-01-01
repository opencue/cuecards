/**
 * The small process that waits for the agent in place of Node (Linux and macOS).
 *
 * `cue launch` starts the agent as always, then replaces itself with a Perl program by `process.execve`. The process
 * id, the terminal and the children stay, so the agent is still the child of the launcher and the waiter gets its
 * exit status from the kernel. It needs about half a megabyte of its own where Node needs about 70.
 *
 * What the launcher has to do while the session runs and after it is done by a short-lived Node: the waiter starts it
 * when a login file has changed, and once at the end (see `runLaunchJob` in commands/launch.ts).
 *
 * Without `process.execve` (Node before 22.15, Bun), without Perl, on Windows, or with `CUE_LAUNCH_WAITER=0` the
 * launcher waits itself, as before.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { isatty } from "node:tty";

const PERL = ["/usr/bin/perl", "/bin/perl", "/usr/local/bin/perl", "/opt/homebrew/bin/perl", "/run/current-system/sw/bin/perl"];
const STTY = ["/bin/stty", "/usr/bin/stty", "/run/current-system/sw/bin/stty"];

/** Separates the values for the waiter in one variable. No path contains it in practice; if one does, Node waits. */
const SEP = "\x1f";

/** How a job ends that did everything but could not write a login. */
export const JOB_LOGIN_FAILED = 75;

/** Core Perl without modules: each one would cost memory for the whole session. */
const WAITER = String.raw`
my ($pid, $label, $sttybin, $tty, $stty, $cwd, $home, $runtime, @cmd) = split /\x1f/, delete $ENV{CUE_LAUNCH_WAIT}, -1;
my ($hups, $terms, $since, $closed, $status, $job) = (0, 0, 0, 0, undef, 0);
my ($seen, $ran, $trying, $tried, $pause, $failed, %ids) = ('', 0, '', 0, 5, 0);

# Ctrl-C reaches the agent by itself, as part of the same foreground group. It decides what that means. Away from a
# terminal an INT was meant for this process alone.
my $ints = 0;
$SIG{$_} = sub {} for qw(QUIT USR1 CHLD);
$SIG{INT} = sub { $ints++ };
$SIG{HUP} = sub { $hups++; $closed = 1 };
$SIG{TERM} = sub { $terms++ };
$SIG{PIPE} = 'DEFAULT';

# Look like the launcher: cue finds it by its command line, an OOM guard by its name.
$label =~ tr/\n/\0/;
$0 = $label . "\0" x 4096;
if (open my $h, '>', '/proc/self/comm') { print $h 'cue-launch'; close $h }

my $next = time + 5;

sub node {
  my ($kind) = @_;
  my $p = fork;
  return $p || 0 if !defined $p || $p;
  $SIG{$_} = 'DEFAULT' for qw(INT QUIT USR1 CHLD HUP TERM);
  $ENV{CUE_LAUNCH_JOB} = $kind;
  setpgrp(0, 0) if $kind eq 'reconcile';
  if ($kind eq 'reconcile' || $closed) {
    open STDIN, '<', '/dev/null'; open STDOUT, '>', '/dev/null'; open STDERR, '>', '/dev/null';
  }
  chdir $cwd or chdir '/';
  { exec { $cmd[0] } @cmd }
  exit 127;
}

# Times have whole seconds: a file changed just now may change again unseen, so it counts as new once more.
sub version {
  my @s = stat $_[0] or return '-';
  return join ',', @s[1, 7, 9, 10], $s[10] >= time - 1 ? time : ();
}

# The accounts a settings file names. Claude Code rewrites it all the time; only these matter here.
sub ids {
  my ($file) = @_;
  my $version = version($file);
  my $old = $ids{$file};
  return $old->[1] if $old && $old->[0] eq $version;
  my ($text, %found) = ('');
  if (open my $h, '<', $file) {
    while (read $h, my $part, 65536) {
      $text = (length $text > 200 ? substr($text, -200) : $text) . $part;
      $found{$1} = 1 while $text =~ /"accountUuid"\s*:\s*"([^"]*)"/g;
    }
  }
  $ids{$file} = [$version, join ',', sort keys %found];
  return $ids{$file}[1];
}

sub logins {
  my @dirs = ($runtime, "$home/.claude");
  if (opendir my $h, "$home/.claude-accounts") {
    push @dirs, map { "$home/.claude-accounts/$_" } sort grep { !/^\.\.?$/ } readdir $h;
  }
  return join '|', ids("$home/.claude.json"),
    map { ($_, version("$_/.credentials.json"), ids("$_/.claude.json"), ids("$_/.config.json")) } @dirs;
}

# A login counts as seen only once the job for it succeeded. After a failure the pause grows from 5 to 60 seconds.
sub finished {
  my ($ok) = @_;
  $job = 0;
  if ($ok) { ($seen, $ran, $failed, $pause) = ($trying, $tried, 0, 5) }
  else { $pause = $failed++ ? $pause * 2 : 5; $pause = 60 if $pause > 60 }
  $next = time + $pause;
}

while (1) {
  my $p;
  while (($p = waitpid -1, 1) > 0) {
    if ($p == $pid) { $status = $? } elsif ($p == $job) { finished($? == 0) }
  }
  last if defined $status;
  if ($p < 0) { $status = 1 << 8; last }
  my $now = time;
  # Every signal goes on to the agent, which decides what it means. However long it takes to end, nothing is cleaned up
  # under it.
  while ($terms) { $terms--; kill 'TERM', $pid }
  while ($ints) { $ints--; kill 'INT', $pid if !foreground() }
  if ($hups) {
    # A closed terminal has told the agent already; a signal to this process alone has not.
    $since ||= $now;
    if (abs($now - $since) >= 2) {
      while ($hups) { $hups--; kill 'HUP', $pid }
      $since = 0;
    }
  }
  if ($runtime ne '' && !$job && ($now >= $next || $next - $now > $pause)) {
    $next = $now + $pause;
    my $logins = logins();
    if ($logins ne $seen || abs($now - $ran) >= 600) {
      ($trying, $tried) = ($logins, $now);
      $job = node('reconcile') or finished(0);
    }
  }
  # Short: an agent that ends just before this sleep does not interrupt it.
  select undef, undef, undef, $hups ? 0.5 : 1;
}

# Whether the terminal is still ours. A launch in the background must not change it under another program.
sub foreground {
  my $own = '';
  if (open my $h, '<', "/proc/$$/stat") { ($own) = <$h> =~ /\) \S+ \d+ (\d+ \d+ \d+ -?\d+)/; $own = join ' ', (split / /, $own)[0, 3] }
  else { $own = qx{ps -o pgid=,tpgid= -p $$ 2>/dev/null} }
  my ($group, $front) = $own =~ /(-?\d+)/g;
  return defined $front && $group == $front;
}

# An agent that was killed leaves the terminal in its own mode.
if ($stty ne '' && foreground()) {
  my $p = fork;
  if (defined $p && !$p) {
    $SIG{TTOU} = 'IGNORE';
    open STDIN, '<&', $tty if $tty;
    open STDERR, '>', '/dev/null';
    { exec { $sttybin } 'stty', $stty }
    exit 127;
  }
  waitpid $p, 0 if $p;
}

if (@cmd) {
  for (1 .. 100) {
    last if !$job || waitpid($job, 1);
    select undef, undef, undef, 0.05;
  }
  # It must not write logins after the clean-up. Its files appear by rename, so none is left half-written.
  if ($job && !waitpid($job, 1)) { kill 'KILL', $job; waitpid $job, 0 }
  # Again when it failed: a signal may hit it before it can ignore signals, and an update of cue or Node that runs just
  # now takes their files away for some seconds. The logins of the session depend on it.
  my ($done, $kind) = (0, 'end');
  for my $pause (1, 2, 4, 8, 15, 0) {
    my $p = node($kind);
    if ($p) { waitpid $p, 0; $done = $? == 0; $kind = 'again' if $? >> 8 == 75 }
    last if $done;
    select undef, undef, undef, $pause;
  }
  print STDERR "cue: the clean-up after the session failed; a login renewed in it may be missing at the next start\n" if !$done;
}

my $signal = $status & 127;
# A shell stops its script only when it sees that Ctrl-C ended the program.
if ($signal == 2) { $SIG{INT} = 'DEFAULT'; kill 'INT', $$ }
exit($signal ? 128 + $signal : $status >> 8);
`;

type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never;

function executable(paths: string[]): string | undefined {
  return paths.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The Perl that can take over here, or undefined: then the launcher waits itself. */
export function waiterProgram(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== "linux" && process.platform !== "darwin") return undefined;
  if (env.CUE_LAUNCH_WAITER === "0" || !process.argv[1]) return undefined;
  if (typeof (process as { execve?: unknown }).execve !== "function") return undefined;
  return executable(PERL);
}

export interface Handover {
  /** The agent, a child of this process that runs already. Does not return, and runs no exit handlers. */
  (pid: number): void;
}

/**
 * Get everything ready before the agent starts, so that the terminal is read while it is still ours.
 * `state` is what the job at the end needs; it must hold no secret. Undefined: there is nothing to do at the end.
 */
export function prepareHandover(opts: { agent: string; state?: unknown; reconcileDir?: string }): Handover | undefined {
  const perl = waiterProgram();
  if (!perl) return undefined;
  const tty = [0, 1, 2].find((fd) => isatty(fd));
  const sttyBin = tty === undefined ? undefined : executable(STTY);
  let mode = "";
  if (sttyBin) {
    const result = spawnSync(sttyBin, ["-g"], { stdio: [tty, "pipe", "ignore"], encoding: "utf8" });
    if (result.status === 0) mode = result.stdout.trim();
  }
  const label = [process.argv0, process.argv[1]!, "launch", opts.agent];
  let cwd = "/";
  try {
    cwd = process.cwd();
  } catch {
    /* deleted */
  }
  const values = [
    label.join("\n"), sttyBin ?? "", String(tty ?? ""), mode, cwd, homedir(), opts.reconcileDir ?? "",
    ...(opts.state === undefined ? [] : [process.execPath, ...process.execArgv.filter((arg) => !arg.startsWith("--inspect")), process.argv[1]!, "launch"]),
  ];
  if (values.some((value) => value.includes(SEP))) return undefined;

  // Settings for other Perl programs could load modules into this one or make it print.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PERL")));
  env.PERL_BADLANG = "0";
  env.CUE_NO_UPDATE_CHECK = "1";
  env.CUE_LAUNCH_WAITER_CODE = WAITER;
  if (opts.state !== undefined) env.CUE_LAUNCH_STATE = JSON.stringify(opts.state);
  // A failed execve ends Node and leaves the agent alone. What can fail is the size: Linux takes 128 KB for one value
  // and about 2 MB in all, macOS 1 MB in all. Far below that, or Node waits.
  const sizes = [...Object.entries(env).map(([name, value]) => Buffer.byteLength(`${name}=${value}`)),
    Buffer.byteLength(values.join(SEP)) + 64];
  if (Math.max(...sizes) > 100_000 || sizes.reduce((sum, size) => sum + size + 9, 0) > 500_000) return undefined;
  // Node saves its compile cache on a normal exit only, and this process will have none.
  try {
    (nodeModule as { flushCompileCache?: () => void }).flushCompileCache?.();
  } catch {
    /* the next start is a little slower */
  }
  return (pid) => {
    env.CUE_LAUNCH_WAIT = [String(pid), ...values].join(SEP);
    // The last argument only makes room for the command line that the waiter shows.
    const args = ["perl", "-e", "eval delete $ENV{CUE_LAUNCH_WAITER_CODE}; die $@", "x".repeat(Buffer.byteLength(label.join("\n")))];
    (process as unknown as { execve: Execve }).execve(perl, args, env);
  };
}
