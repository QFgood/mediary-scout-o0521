# Agent API：让编程 agent 直接操作巡影

桌面版和 Docker 实例都提供一组本地 HTTP 接口，Claude Code、Codex、opencode 这类编程 agent 可以不打开网页就操作巡影：改设置、发起获取、看进度。

Bearer Token 使用实例所有者账号。已登录的多用户会话只能操作自己的库和个人配置，全量巡检与全局巡检时间仍由实例所有者管理。

## 开启

**桌面版**：自动开启。第一次启动时会生成 token，并把地址和 token 写到 `~/.mediary/agent.json`，skill 就从这个文件读。

**Docker**：

1. 生成一个随机 token：`openssl rand -hex 32`。这个 token 能改设置、发起获取，别用短的或好猜的。
2. 写进部署目录的 `.env`：`MEDIA_TRACK_AGENT_TOKEN=<上一步的输出>`，然后在部署目录运行 `docker compose up -d`。
3. 在跑编程 agent 的那台电脑上自己建连接文件（这台电脑要能访问实例，比如同一局域网或 Tailscale）：

```bash
mkdir -p ~/.mediary && chmod 700 ~/.mediary
printf '{"baseUrl":"http://<主机IP>:3000","token":"<同一个 token>"}\n' > ~/.mediary/agent.json
chmod 600 ~/.mediary/agent.json
```

## 装上 skill

skill 在本仓库的 `skills/mediary-scout` 里。桌面版用户手上没有仓库，先拉一份：

```bash
git clone --depth 1 https://github.com/fancydirty/mediary-scout /tmp/mediary-scout
mkdir -p ~/.claude/skills/ && cp -r /tmp/mediary-scout/skills/mediary-scout ~/.claude/skills/      # 或 ~/.codex/skills/、~/.config/opencode/skills/
```

Windows 上在 Git Bash 里跑同样的命令，或者手动把 `skills/mediary-scout` 文件夹复制到 `%USERPROFILE%\.claude\skills\`。

skill 用 `curl` 和 `jq` 调接口。Git Bash 不带 `jq`，Windows 上先装一下（`winget install jqlang.jq`）；macOS / Linux 没有的话用 `brew install jq` 或 `apt install jq`。

之后直接跟 agent 说「帮我找进击的巨人第二季」「蜘蛛侠下好了吗」「把画质改成 high」就行。能说哪些话见 [`skills/mediary-scout/SKILL.md`](../skills/mediary-scout/SKILL.md)。

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/agent/config` | 读设置（密钥打码） |
| `PUT` | `/api/agent/config` | 改部分设置（拒绝写回打码的 `***`） |
| `GET` | `/api/agent/search?query=片名&type=tv` | 只读搜索。默认 TMDB（`type` 可省略，支持 `movie` 或 `tv`）；传 `source=anilist` 搜索 AniList |
| `POST` | `/api/agent/acquire` | 查 TMDB 后入队获取（有歧义返回 409） |
| `POST` | `/api/agent/patrol` | 立即巡检一轮 |
| `GET` | `/api/agent/library` | 在追的作品和缺的集 |
| `GET` | `/api/agent/activity` | 正在跑的任务和最近的通知 |

单用户局域网直连可直接调用，无需填写 Token。外网隧道和多用户请求须提供有效的 `Authorization: Bearer <token>` 或已登录的 `mt_session` Cookie。未通过鉴权且未配置 Token 时返回 404，已配置 Token 时返回 401。远程识别沿用网页规则，实例应通过可信局域网或保留 Cloudflare 请求头的隧道访问。

需要先选片的客户端可调用搜索接口并展示返回的 `items`，其中 `posterPath` 是 TMDB 海报路径，缺少海报时为 `null`。用户确认后，向获取接口提交选中的 `tmdbId`、`type` 和需要的 `season`。

AniList 搜索返回 `source: "anilist"`，候选包含 `anilistId`、`posterUrl`、`episodeCount` 和 `reserve`。获取时只提交该作品的 `anilistId`（可选 `storageId`）；需要预定时同时传 `reserve: true`。
