#!/usr/bin/env bash
# Host diagnostics only. Never touches executor env, vault, state or orders.
set -euo pipefail
set +x
fail() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }
[[ ${EUID} -eq 0 ]] || fail ROOT_REQUIRED
[[ $# == 1 && ( $1 == --verify || $1 == --apply ) ]] || fail 'Usage: install-log-retention.sh --verify|--apply'
target=/etc/systemd/journald.conf.d/70-coinops-retention.conf
policy=$'[Journal]\nStorage=persistent\nCompress=yes\nSystemMaxUse=6G\nSystemKeepFree=4G\nMaxRetentionSec=35day\nMaxFileSec=1day'
systemctl is-active --quiet systemd-journald || fail JOURNAL_UNAVAILABLE
systemctl is-active --quiet coinops-live-executor || fail EXECUTOR_NOT_ACTIVE
before=$(systemctl show coinops-live-executor --property MainPID --value)
[[ $before =~ ^[1-9][0-9]*$ ]] || fail EXECUTOR_PID_REQUIRED
if [[ $1 == --apply ]]; then
  # Reserve ample room before raising journald's size ceiling. Never vacuum.
  available=$(df -B1 --output=avail /var/log | tail -n 1 | tr -d ' ')
  [[ $available =~ ^[0-9]+$ && $available -ge 8589934592 ]] || fail DISK_HEADROOM_REQUIRED
  [[ ! -L /etc/systemd/journald.conf.d && ! -L $target ]] || fail SYMLINK_FORBIDDEN
  install -d -m 0755 /etc/systemd/journald.conf.d
  if [[ -e $target ]]; then
    [[ -f $target && $(cat "$target") == "$policy" ]] || fail EXISTING_POLICY_DIFFERS
  else
    temporary=$(mktemp /etc/systemd/journald.conf.d/.coinops-retention.XXXXXX)
    trap 'rm -f -- "${temporary:-}"' EXIT
    printf '%s\n' "$policy" > "$temporary"
    chmod 0644 "$temporary"
    chown root:root "$temporary"
    mv -T "$temporary" "$target"
    # journald's supported restart keeps the executor process and its streams.
    systemctl restart systemd-journald
  fi
fi
[[ -f $target && ! -L $target && $(cat "$target") == "$policy" ]] || fail RETENTION_POLICY_MISMATCH
systemctl is-active --quiet systemd-journald || fail JOURNAL_UNAVAILABLE
systemctl is-active --quiet coinops-live-executor || fail EXECUTOR_NOT_ACTIVE
[[ $(systemctl show coinops-live-executor --property MainPID --value) == "$before" ]] || fail EXECUTOR_PID_CHANGED
printf 'LOG_RETENTION_PASS max_age=35days max_bytes=6GiB keep_free=4GiB executor_pid_unchanged=true\n'
# Size/free-space safety bounds may shorten log age. This does not promise
# historical logs that have already rotated; financial audit stays separate.
