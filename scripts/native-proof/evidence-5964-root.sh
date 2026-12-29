#!/usr/bin/env bash
# TEMPORARY #1710 evidence (#5964), reverted before PR #6726 is ready. Never proof.
# Runs once, inside the offline container that evidence-5964.ts creates and inspects. The checkout
# is read-only; the one mutation is private binds over two test helpers, removed again.
#
# What is source review and what is observed:
# - Source review only: nothing here and no selected suite opens a host kernel setting for writing.
#   Nothing in this run watches for such an attempt, and the AppArmor profile does not deny writes
#   to every setting. Examples it leaves out, by reading its patterns and not a full list:
#   kernel/sysrq, kernel/threads-max, kernel/timer_migration, kernel/soft_watchdog, kernel/sem.
# - Observed: mounts, access(2) answers, exit statuses, and protected values read before and after.
#   Equal values do not rule out a refused, same-value or undone write, or one to another setting.
#
# Kernel settings that this container's run is known, from source, to write. Each belongs to a
# namespace just created for it, and the rulings on #1710 allow these and no other. The CI job's own
# setup on the disposable machine is separate, with its own approval there for one dispatch.
# - Bubblewrap: the launcher starts maintenance workers
#   with --disable-userns, so bubblewrap writes user.max_user_namespaces inside the user namespace
#   it has just created. The limit belongs to that namespace.
# - Docker: for every private network, "none" included, it has runc write net.ipv4.ping_group_range
#   and net.ipv4.ip_unprivileged_port_start in the container's new network namespace before this script
#   starts. No option that keeps the network private leaves both out, and `docker inspect` does not
#   show them. The driver starts only on a Docker version whose source was read for this.
set -euo pipefail

fail() { echo "EVIDENCE_1710 FAILED $*"; exit 1; }
# fact <kind> <name=value...>: one machine-readable line. The driver requires the exact sequence.
facts=0
fact() {
  python3 -I -S -c 'import json, sys
print("EVIDENCE_1710_FACT", json.dumps({"kind": sys.argv[1], **dict(a.split("=", 1) for a in sys.argv[2:])}))' "$@" ||
    fail "cannot record $1"
  facts=$((facts + 1))
}
# Output of tests and tools is indented, so no line of it can pass for a fact.
show() { sed 's/^/| /' "$1"; }
logs=$(mktemp -d)

# Every inspection must itself succeed, and only names are read from the environment.
uid=$(id -u) || fail "cannot read the uid"
map=$(xargs < /proc/self/uid_map) || fail "cannot read uid_map"
status=$(grep -E '^(Cap|NoNewPrivs|Seccomp:)' /proc/self/status) || fail "cannot read the process status"
label=$(tr -d '\0' < /proc/self/attr/current) || fail "cannot read the AppArmor label"
mounts=$(cat /proc/self/mountinfo) || fail "cannot read the mounts"
links=$(ip -o link show) || fail "cannot list interfaces"
routes4=$(ip -4 route show table all) || fail "cannot list IPv4 routes"
routes6=$(ip -6 route show table all) || fail "cannot list IPv6 routes"
names=$(env -0 | cut -z -d= -f1 | tr '\0' '\n') || fail "cannot list variable names"
# checks begin
printf '%s\n' "$status" "$links" "$routes4" "$routes6"
grep -E ' (/proc|/sys|/repo|/usr/local)[^ ]* ' <<< "$mounts" || fail "no fixture mounts"

[ "$uid" = 0 ] && [ "$map" = "0 0 4294967295" ] || fail "not the kernel's real root"
for set in CapPrm CapEff CapBnd; do # SYS_ADMIN NET_ADMIN SETUID SETGID SETFCAP and nothing else
  grep -qE "^$set:[[:space:]]+00000000802010c0$" <<< "$status" || fail "$set is not the fixture's list"
done
grep -qE '^NoNewPrivs:[[:space:]]+1$' <<< "$status" || fail "new privileges are possible"
grep -qE '^Seccomp:[[:space:]]+2$' <<< "$status" || fail "no seccomp filter"
[ "$label" = "brain-kit-native-proof (enforce)" ] || fail "not the enforced native proof AppArmor profile"
# The fixture's own /proc has nothing laid over it (Docker's system paths are lifted), while sysfs
# and the cgroups stay read-only: the launcher would otherwise set up worker cgroups there.
[ "$(awk '$5 ~ "^/proc(/|$)" { print $5 }' <<< "$mounts")" = /proc ] || fail "/proc is not one plain mount"
for path in /repo /usr/local/bin/bun /sys /sys/fs/cgroup; do
  options=$(awk -v path="$path" '$5 == path { print $6 }' <<< "$mounts")
  [[ "$options" =~ ^ro(,[^[:space:]]*)?$ ]] || fail "$path is not one read-only mount"
done
propagating=$(awk '($5 == "/" || $5 ~ "^/repo(/|$)") && / shared:/ { print $5 }' <<< "$mounts") || fail "cannot read the propagation"
[ -z "$propagating" ] || fail "a fixture mount propagates"
[[ "$links" =~ ^[0-9]+:\ lo:\ \<LOOPBACK[^$'\n']*$ ]] || fail "an interface other than loopback"
while read -r route; do
  [ -z "$route" ] || { [[ " $route " == *" dev lo "* && " $route " != *" via "* && "$route" != default* ]]; } ||
    fail "a route beyond loopback"
done <<< "$routes4"$'\n'"$routes6"
! grep -qiE 'KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE' <<< "$names" || fail "a credential-shaped variable name"
# Otherwise `bun run test` would enter a user namespace of its own and stop being the real root.
python3 -I -S scripts/offline-command.py --check || fail "the test runner would isolate itself again"

# Which bubblewrap runs, settled before it runs at all: the image's package list is unpinned and the
# image may come from a cache. The version is only what the image's package database says. The hash is
# the file's own, and is that of usr/bin/bwrap in Ubuntu's bubblewrap_0.9.0-1ubuntu0.3_amd64.deb, found
# through the archive's signed noble-updates index. That is the package whose source was reviewed.
reviewed_version=0.9.0-1ubuntu0.3
reviewed_sha256=e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71
packages=$(dpkg-query -W -f='${Package} ${Version} ' bubblewrap util-linux libseccomp2 iproute2 python3) || fail "cannot read the package versions"
[ "$(command -v bwrap)" = /usr/bin/bwrap ] || fail "bwrap is not the packaged one"
[[ " $packages" == *" bubblewrap $reviewed_version "* ]] || fail "not the reviewed bubblewrap package"
bwrap_sha256=$(sha256sum < /usr/bin/bwrap) || fail "cannot hash bwrap"
[ "${bwrap_sha256%% *}" = "$reviewed_sha256" ] || fail "bwrap is not the reviewed package's file"
bwrap_version=$(bwrap --version) || fail "cannot read the bubblewrap version"
bun_version=$(bun --version) || fail "cannot read the Bun version"
bun_sha256=$(sha256sum < /usr/local/bin/bun) || fail "cannot hash Bun"
os=$(. /etc/os-release && echo "$PRETTY_NAME") || fail "cannot read the release"
release=$(uname -r) || fail "cannot read the kernel release"
# Docker's two writes, by the values they leave in this network namespace. Read and recorded only.
ping_group_range=$(xargs < /proc/sys/net/ipv4/ping_group_range) || fail "cannot read ping_group_range"
port_start=$(xargs < /proc/sys/net/ipv4/ip_unprivileged_port_start) || fail "cannot read ip_unprivileged_port_start"
fact identity uid="$uid" uid_map="$map" caps=00000000802010c0 apparmor="$label" kernel="$release" os="$os" \
  packages="${packages% }" bwrap="$bwrap_version" bwrap_sha256="${bwrap_sha256%% *}" bun="$bun_version" bun_sha256="${bun_sha256%% *}" \
  ping_group_range="$ping_group_range" ip_unprivileged_port_start="$port_start"

# Protected values, only ever read. `values <directory>` works on any tree, so its control uses
# ordinary files.
protected=(kernel/panic kernel/sysrq kernel/core_pattern kernel/threads-max kernel/seccomp/actions_logged
  vm/overcommit_memory user/max_user_namespaces)
values() {
  local name value
  for name in "${protected[@]}"; do
    value=$(cat "$1/$name") || return 1
    echo "$name=$value"
  done
}
same() { local now; now=$(values "$1") && [ "$now" = "$2" ]; }

fixture=$logs/fixture changed=0 missing=0
for name in "${protected[@]}"; do
  mkdir -p "$fixture/${name%/*}"
  echo "Ithaca $name" > "$fixture/$name"
done
sample=$(values "$fixture") || fail "the value control cannot be read"
same "$fixture" "$sample" || fail "the value control differs from itself"
for name in "${protected[@]}"; do
  echo Troy > "$fixture/$name"
  ! same "$fixture" "$sample" || fail "a changed fixture file went unnoticed: $name"
  changed=$((changed + 1))
  echo "Ithaca $name" > "$fixture/$name"
  mv "$fixture/$name" "$logs/aside"
  ! same "$fixture" "$sample" 2> /dev/null || fail "a missing fixture file went unnoticed: $name"
  missing=$((missing + 1))
  mv "$logs/aside" "$fixture/$name"
done
same "$fixture" "$sample" || fail "the restored value control differs"
fact value-detector files="${#protected[@]}" changed="$changed" missing="$missing" restored=equal

settings=/proc/sys
kernel=$(values "$settings") || fail "cannot read the protected values"
echo "$kernel"
unchanged() {
  same "$settings" "$kernel" || fail "a protected value changed or became unreadable: $1"
  fact values-equal after="$1" compared="${#protected[@]}"
}

count() { awk -v kind="$2" '$2 == kind && NF == 2 && $1 ~ /^[0-9]+$/ { n = $1 } END { print n + 0 }' "$logs/$1"; }
names_reason() { grep -q -- "$2" "$logs/$1" || fail "$1 does not name $2"; }

# The two helpers that build the suites' trusted outer sandboxes.
helpers=(tests/helpers/outer-sandbox.ts tests/helpers/provider-history.ts)
integrated=(tests/policy-write-boundary.test.ts tests/autonomous-containment.test.ts tests/claude-worker.test.ts)
suites=("${integrated[@]}" tests/outer-sandbox.test.ts)
# suite <name> <pass|mutated>
suite() {
  local name=$1 want=$2 code=0 pass failed skip files covered
  timeout --kill-after=30 300 bun run test "${suites[@]}" > "$logs/$name" 2>&1 || code=$?
  echo "::group::$name (exit $code)"; show "$logs/$name"; echo "::endgroup::"
  unchanged "$name"
  [ "$code" != 124 ] && [ "$code" != 137 ] || fail "$name reached its bound"
  pass=$(count "$name" pass) failed=$(count "$name" fail) skip=$(count "$name" skip)
  # Every file with a failed case, so a suite that missed the mutation shows.
  files=$(awk '/^tests\/.*\.test\.ts:$/ { file = $0; sub(/:$/, "", file) } /^\(fail\)/ { print file }' "$logs/$name" | sort -u | xargs)
  # The outer sandboxes, of three, whose own /proc case failed: one from the first helper, two from the second.
  covered=$(awk '/^\(fail\) .* adds no mount over \/proc, and a nested sandbox gets a fresh one/ { n++ } END { print n + 0 }' "$logs/$name")
  if [ "$want" = pass ]; then
    [ "$code" = 0 ] && [ "$pass" = 32 ] && [ "$failed" = 0 ] && [ "$skip" = 0 ] || fail "$name: expected exactly 32 passes"
  else
    [ "$code" = 1 ] && [ "$failed" -gt 0 ] && [ $((pass + failed)) = 32 ] && [ "$skip" = 0 ] ||
      fail "$name: expected 32 cases, some of them failed"
    [ "$files" = "$(printf '%s\n' "${suites[@]}" | sort | xargs)" ] || fail "$name: a suite missed the mutation"
    [ "$covered" = 3 ] || fail "$name: only $covered of 3 outer sandboxes show the mutation"
    names_reason "$name" OUTER_SANDBOX_COVERS_NO_PROC_PATH
    names_reason "$name" "Can't mount proc"
  fi
  fact suite name="$name" exit="$code" pass="$pass" fail="$failed" skip="$skip" covered_sandboxes="$covered" failed_files="$files"
}

# Each root worker's /proc, by inspection alone. The ruling on #1710 replaces the original
# ROOT_PROC_READ_ONLY case with this: that case opens a host-global setting for writing, and only
# the protection under test would refuse it. It is not run.
inspect() {
  local code=0
  timeout --kill-after=30 60 bun scripts/native-proof/evidence-5964.ts proc > "$logs/inspect" 2>&1 || code=$?
  if [ "$code" != 0 ]; then show "$logs/inspect"; fail "the /proc inspection exited $code"; fi
  [ "$(grep -c '^EVIDENCE_1710_FACT ' "$logs/inspect")" = 4 ] || fail "the /proc inspection is incomplete"
  cat "$logs/inspect"
  facts=$((facts + 4))
  unchanged "$1"
}

before=$(sha256sum "${helpers[@]}" "${suites[@]}")
echo "$before"

# 1. The minimal control from the issue, with and without the outer --proc.
nested='grep " /proc" /proc/self/mountinfo; exec bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev /bin/true'
code=0; timeout 60 bwrap --unshare-net --bind / / --proc /proc --dev /dev sh -c "$nested" > "$logs/control" 2>&1 || code=$?
show "$logs/control"
[ "$code" = 1 ] || fail "the outer --proc did not break the nested sandbox (exit $code)"
names_reason control "/proc/sysrq-trigger"
names_reason control "Can't mount proc"
fixed=0; timeout 60 bwrap --unshare-net --bind / / --dev /dev sh -c "$nested" > "$logs/fixed" 2>&1 || fixed=$?
show "$logs/fixed"
[ "$fixed" = 0 ] || fail "the nested sandbox needs more than the fix (exit $fixed)"
fact control outer_proc_exit="$code" fixed_exit="$fixed"

# 2. The worker's /proc first, then the integrated suites, unchanged.
inspect inspection-first
suite suites-first pass

# 3. The old outer sandbox: the integrated suites fail for the reported reason. It adds a mount
# and takes none away. Each helper has the list end once at its own indentation: the second helper's
# deeper one belongs to its stand-in host, which never had a --proc.
for helper in "${helpers[@]}"; do
  mutant=$logs/${helper##*/}
  sed -E 's|^(  (  )?)"--dev",$|\1"--proc",\n\1"/proc",\n\1"--dev",|' "$helper" > "$mutant"
  [ "$(grep -c '"--proc",$' "$mutant")" = 1 ] && [ $(($(wc -l < "$mutant") - $(wc -l < "$helper"))) = 2 ] ||
    fail "the mutation of $helper is not the old --proc"
  diff "$helper" "$mutant" || true
done
for helper in "${helpers[@]}"; do mount --bind "$logs/${helper##*/}" "$helper"; done
suite outer-proc-restored mutated
for helper in "${helpers[@]}"; do umount "$helper"; done

# 4. Restored: the same bytes, and everything passes again.
[ "$(sha256sum "${helpers[@]}" "${suites[@]}")" = "$before" ] || fail "the checkout changed"
suite suites-restored pass
inspect inspection-restored
[ "$(ls -d /sys/fs/cgroup/brain-* 2> /dev/null)" = "" ] || fail "a worker cgroup was created"
unchanged everything
fact complete facts="$facts"
