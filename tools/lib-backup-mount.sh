# lib-backup-mount.sh — the backup folder may live on a removable drive (sourced by the backup writers).
# .dev-instance.json "backupsMount" names the mount point that must be mounted before anything is written under
# BACKUP_DIR. Unmounted, the mount point is an empty directory on the root disk, and `mkdir -p` through the
# .backups link would quietly fill the root disk instead (a full root disk can wipe the browser's OPFS = the DB).
# backup_mount_ok: returns 0 when no drive is configured or it is mounted; else prints why and returns 1.
backup_mount_ok() {
  local root m
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  m="$(node -e 'try{const v=require(process.argv[1]).backupsMount;if(v)console.log(v)}catch{}' "$root/.dev-instance.json" 2>/dev/null)"
  [ -z "$m" ] && return 0
  mountpoint -q "$m" && return 0
  echo "FATAL: backup drive $m is not mounted; not writing backups to the root disk"
  return 1
}
