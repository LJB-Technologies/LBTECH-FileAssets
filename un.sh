#!/bin/bash
#
# deprovision.sh  —  strip enterprise enrollment from a ChromeOS device
#
# Works from VT2/VT3 on a running dev-mode system, and from the recovery
# image's root shell (Ctrl+Alt+F2). In recovery it mounts the stateful
# partition itself, since recovery never mounts it.
#
#   curl -fsSL URL | sudo bash -s -- --status
#   curl -fsSL URL | sudo bash -s -- --phase1
#   <reboot>
#   curl -fsSL URL | sudo bash -s -- --phase2
#   <reboot>
#
set -uo pipefail

MARKER_NAME=".deprovision_phase1"
STATE_ROOT="/"
MOUNTED_HERE=0

REL_TARGETS=(
  "home/chronos/Local State"
  "home/chronos/.oem_enterprise"
  "home/chronos/.oem_enterprise_enrollment"
  "home/chronos/.oem_enterprise_enrollment_request"
  "home/chronos/.android"
  "var/lib/whitelist"
  "var/lib/devicesettings"
  "var/cache/device_policy"
  "mnt/stateful_partition/unencrypted/preserve"
)

PHASE=""
DO_GBB=0
ASSUME_YES=0

for arg in "$@"; do
  case "$arg" in
    --phase1) PHASE=1 ;;
    --phase2) PHASE=2 ;;
    --status) PHASE=status ;;
    --gbb)    DO_GBB=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    -h|--help) [ -f "$0" ] && sed -n '2,17p' "$0" || echo "see README"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "must run as root"

# curl | bash leaves stdin pointing at the script; move it back to the tty
if [ ! -t 0 ] && [ -e /dev/tty ]; then exec < /dev/tty; fi

stateful_mounted() { [ -d /mnt/stateful_partition/unencrypted ]; }
in_recovery()      { ! stateful_mounted; }
in_dev_mode()      { [ "$(crossystem devsw_cur 2>/dev/null)" = "1" ]; }
tpm_clear_armed()  { [ "$(crossystem clear_tpm_owner_request 2>/dev/null)" = "1" ]; }
marker_path()      { echo "${STATE_ROOT%/}/mnt/stateful_partition/$MARKER_NAME"; }

confirm() {
  [ "$ASSUME_YES" -eq 1 ] && return 0
  read -r -p "$1 [y/N] " reply
  case "$reply" in y|Y|yes|YES) return 0 ;; *) echo "aborted"; exit 1 ;; esac
}

# Mount the stateful partition ourselves when recovery hasn't done it.
acquire_state() {
  stateful_mounted && { STATE_ROOT="/"; return 0; }

  say "Recovery environment — stateful partition is not mounted"
  [ -d /mnt/stateful_partition ] || mkdir -p /mnt/stateful_partition
  local dev
  for dev in /dev/mmcblk0p1 /dev/mmcblk1p1 /dev/nvme0n1p1 /dev/sda1 /dev/sdb1; do
    [ -b "$dev" ] || continue
    if mount -o rw "$dev" /mnt/stateful_partition 2>/dev/null; then
      if [ -d /mnt/stateful_partition/unencrypted ]; then
        MOUNTED_HERE=1
        STATE_ROOT="/"
        echo "  mounted $dev"
        return 0
      fi
      umount /mnt/stateful_partition 2>/dev/null || true
    fi
  done
  die "could not find/mount the stateful partition — check 'lsblk' by hand"
}

release_state() {
  [ "$MOUNTED_HERE" -eq 1 ] || return 0
  sync
  umount /mnt/stateful_partition 2>/dev/null || warn "umount failed; reboot will sort it out"
}
trap release_state EXIT

ui_alive() { pgrep -f '/opt/google/chrome/chrome' >/dev/null 2>&1; }

stop_ui() {
  in_recovery && { echo "  (no UI running in recovery)"; return 0; }
  say "Stopping the UI"
  stop ui >/dev/null 2>&1 || true
  for ((i = 0; i < 40; i++)); do
    ui_alive || break
    pkill -f '/opt/google/chrome/chrome' >/dev/null 2>&1 || true
    sleep 0.5
  done
  ui_alive && pkill -9 -f '/opt/google/chrome/chrome' >/dev/null 2>&1 || true
}

# ------------------------------------------------------------------ status ----
status() {
  say "Environment"
  printf '  shell ............ %s\n' "$([ "$(id -u)" -eq 0 ] && echo root || echo "not root")"
  printf '  recovery ......... %s\n' "$(in_recovery && echo yes || echo no)"
  printf '  dev mode ......... %s\n' "$(in_dev_mode && echo yes || echo NO)"
  printf '  block_devmode .... %s\n' "$(crossystem block_devmode 2>/dev/null || echo '?')"
  printf '  TPM clear armed .. %s\n' "$(tpm_clear_armed && echo yes || echo no)"

  if in_recovery; then
    say "Stateful partition"
    warn "not mounted — phase2 cannot delete anything from here until it is"
    echo "  phase2 will mount it itself"
    return 0
  fi

  printf '  phase marker ..... %s\n' "$([ -e "$(marker_path)" ] && echo present || echo absent)"

  say "Enrollment residue"
  local found=0 path
  for path in "${REL_TARGETS[@]}"; do
    [ -e "/$path" ] && { printf '  \033[1;31mHIT\033[0m /%s\n' "$path"; found=1; }
  done
  local n
  n=$(compgen -G "/home/chronos/u-*" 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && { printf '  \033[1;31mHIT\033[0m %s local profiles\n' "$n"; found=1; }
  [ "$found" -eq 0 ] && echo "  clean"
}

# ------------------------------------------------------------------ phase 1 ----
phase1() {
  in_dev_mode || die "not in developer mode"
  say "This arms a TPM owner clear and drops the block_devmode latch"
  confirm "Proceed with phase1?"

  crossystem block_devmode=0 || die "could not clear block_devmode"
  crossystem clear_tpm_owner_request=1 || die "could not arm TPM owner clear"
  tpm_clear_armed || die "TPM clear did not arm"

  touch "$(marker_path)" 2>/dev/null || warn "marker not written (stateful unmounted)"
  say "Phase1 armed"
  echo "  Reboot, then re-run the same command with --phase2"
}

# ------------------------------------------------------------------ phase 2 ----
phase2() {
  acquire_state
  in_dev_mode || die "not in developer mode"

  tpm_clear_armed && { warn "TPM clear still armed — did you reboot after phase1?"; confirm "Continue?"; }

  if [ "$DO_GBB" -eq 1 ]; then
    say "Pinning developer mode in firmware (GBB 0x8091)"
    /usr/share/vboot/bin/set_gbb_flags.sh 0x8091 --no_check_wp >/dev/null 2>&1 ||
      /usr/share/vboot/bin/set_gbb_flags.sh 0x8091 >/dev/null 2>&1 ||
      warn "GBB write failed — WP screw probably still in. Continuing."
  fi

  say "Targets:"
  local path
  for path in "${REL_TARGETS[@]}"; do
    [ -e "${STATE_ROOT%/}/$path" ] && echo "  ${STATE_ROOT%/}/$path"
  done
  compgen -G "${STATE_ROOT%/}/home/chronos/u-*" >/dev/null && echo "  ${STATE_ROOT%/}/home/chronos/u-*"
  confirm "Proceed with phase2?"

  stop_ui

  for path in "${REL_TARGETS[@]}"; do
    path="${STATE_ROOT%/}/$path"
    [ -e "$path" ] || continue
    rm -rf "$path" && echo "  removed $path" || warn "failed: $path"
  done
  for path in "${STATE_ROOT%/}"/home/chronos/u-*; do
    [ -e "$path" ] || continue
    rm -rf "$path" && echo "  removed $path" || warn "failed: $path"
  done

  rm -f "$(marker_path)"
  sync

  say "Phase2 done"
  echo "  Reboot. If it still asks to enroll, powerwash: Ctrl+Alt+Shift+R at sign-in."
}

case "$PHASE" in
  1) phase1 ;;
  2) phase2 ;;
  status|"") status ;;
esac
