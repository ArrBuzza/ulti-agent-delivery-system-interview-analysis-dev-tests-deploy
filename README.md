# Agent Lab

Мультиагентная система доставки: интервью → системный анализ → разработка → тесты → деплой. Бюджет: 0 ₽.

## Статус
Этап 0 — фундамент: монорепо, конституция, Telegram-бот, роутер моделей.

## Быстрый старт

```bash
cp .env.example .env.local
# заполните ключи в .env.local
npm install
npm run dev
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

mkdir -p apps/bot/src

cat > package.json <<'EOF'
{
  "name": "agent-lab",
  "private": true,
  "type": "module",
  "workspaces": ["apps/*"],
  "scripts": {
    "dev": "npm run dev -w @agent-lab/bot",
    "typecheck": "npm run typecheck -w @agent-lab/bot"
  },
  "devDependencies": {
    "@types/node": "^22.10.5",
    "tsx": "^4.19.2",
    "typescript": "^5.7.3"
  }
}
