#!/usr/bin/env bash
# Auto-deploy for the Contabo server (GitHub Actions can't run on this account).
# Cron runs it every 2 minutes. When main has new commits it pulls them, installs packages and restarts pm2.
# Each step is written to $STATE_FILE so the debug console can show "updating / restarting" while it happens.
#
# Install (once, as root):
#   cp ~/heysasa-backend/scripts/deploy.sh /root/deploy.sh && chmod +x /root/deploy.sh
# Cron (crontab -e), unchanged:
#   */2 * * * * /root/deploy.sh >> /root/deploy.log 2>&1
set -u
APP_DIR="${APP_DIR:-/root/heysasa-backend}"
PM2_APP="${PM2_APP:-heysasa-backend}"
STATE_FILE="${DEPLOY_STATE_FILE:-/root/heysasa-deploy-state.json}"
LOCK="/tmp/heysasa-deploy.lock"

exec 9>"$LOCK"
flock -n 9 || exit 0            # a deploy is already running

state() {   # state <name> <message>
  printf '{"state":"%s","at":"%s","from":"%s","to":"%s","message":"%s"}\n' \
    "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${FROM:-}" "${TO:-}" "${2//\"/\'}" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
}
fail() { echo "$(date -Is) deploy failed: $1"; state failed "$1"; exit 1; }

cd "$APP_DIR" || fail "no $APP_DIR"
git fetch -q origin main || exit 0   # network blip: try again in 2 minutes, nothing changed
FROM=$(git rev-parse --short HEAD)
TO=$(git rev-parse --short origin/main)
[ "$FROM" = "$TO" ] && exit 0

echo "$(date -Is) deploying $FROM -> $TO"
state pulling "Pulling $TO"
git merge --ff-only -q origin/main || fail "git merge --ff-only failed (local changes on the server?)"

if ! git diff --quiet "$FROM" "$TO" -- package.json package-lock.json followup-engine/package.json followup-engine/package-lock.json; then
  state installing "Installing packages"
  npm install --omit=dev --no-audit --no-fund || fail "npm install failed"
  if [ -f followup-engine/package.json ]; then
    (cd followup-engine && npm install --omit=dev --no-audit --no-fund) || fail "npm install (followup-engine) failed"
  fi
fi

state restarting "Restarting $PM2_APP"
pm2 restart "$PM2_APP" --update-env || fail "pm2 restart failed"

# Wait for the new process to answer before calling it done.
for i in $(seq 1 30); do
  if curl -fsS -m 3 http://127.0.0.1:3000/health >/dev/null 2>&1; then
    state done "Live on $TO"
    echo "$(date -Is) deployed $TO"
    exit 0
  fi
  sleep 2
done
fail "restarted but /health did not answer within 60 s"
