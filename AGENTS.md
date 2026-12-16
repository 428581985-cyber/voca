# 数据库与上线约定

## 生产数据库

- 生产数据库使用 Neon，不是本机 PostgreSQL。
- 连接地址已保存在本目录的 `.env.neon`，变量名为 `NEON_DATABASE_URL`。
- 执行生产迁移时，读取该变量并仅在子进程环境中赋给 `DATABASE_URL`，在 `jiaci/` 目录运行 `prisma migrate deploy`。
- 常规 `.env` 用于本地开发，不能据此判断生产数据库配置；不要覆盖其中的 `DATABASE_URL`。
- `.env.neon` 含生产凭据，不得提交到 Git、打入部署包或输出其内容、密码和完整连接地址。

## 部署

- 网站托管在腾讯云 **EdgeOne Pages**，已绑定 GitHub 仓库 `origin` 的 **`main`** 分支。
- 线上域名：`https://vacosync.asia`。
- 推送 `main` 会自动触发构建和上线。此项目的部署不使用 SSH，也不依赖 `DEPLOY_HOST` 或腾讯云控制台链接。
- 用户授权部署后，按以下顺序完成，无需重复索要已有的连接信息：
  1. 检查工作区、当前分支和远端状态，确认提交范围。
  2. 使用 `.env.neon` 中的 `NEON_DATABASE_URL` 执行生产数据库迁移，确认成功。
  3. 运行 `npx tsc --noEmit` 及与改动相关的测试。
  4. 仅提交本次改动，创建 Git commit 并运行 `git push origin main`。
  5. 等待 EdgeOne Pages 自动部署，检查 `/api/health` 和 `/api/version`。
- `/api/health` 应返回 HTTP 200 且 `ok: true`、`db: "connected"`；同时确认 `/api/version` 已更新到本次提交，不能只因旧版本健康就宣称上线成功。
- 推送失败、迁移失败或新版本未上线时，报告实际状态，不得强推覆盖远端，也不得把本地构建成功当成部署成功。
