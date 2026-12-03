# Nexus-CFScan v2

Cloudflare 优选 IP 扫描、评级、裂变订阅工具。主界面是「优选池」，扫到的合格 IP 自动进池、自动测；「发现新 IP」一键扫一段；裂变一次生成一个订阅包（V2Ray / Clash / sing-box / Shadowrocket，含二维码）。

## 功能

### 优选池（主界面）

- 一张表：IP、机房、延迟、速度、抖动、丢包率、综合评级。
- 新扫到的合格 IP 自动进池，自动顺序测速（探针 → 延迟 → 速度）。
- 筛选：国家、延迟上限、评级下限；排序：评级、延迟、速度。
- 每 IP 只有两个操作：裂变、删除。
- 主库「优选池」固定（不可改名、不可删除）；可新建自定库，IP 复制保存（主库里还在），自定库可改名、可删除；裂变可跨主库和多个自定库多选。
- 综合评级 = 延迟 40% + 速度 30% + 抖动 20% + 丢包 10%，0–100 分，A / B / C / D 档；只有延迟时为初评。

### 发现新 IP

- 「扫一段」一键按默认参数扫（500 个、32 线程、按地区延迟上限、1 轮探针扫描）。
- 数量：500 / 1000 / 2000 / 全段（或输数字）；全段 = 数量 ≥ 段总数时按顺序全扫、不重不漏。
- 来源：CF官方、CM整理、域名、第三方（第三方默认是空的，自己加）。
- 第一轮即探针扫描：每 IP 只做一次探针 TLS 握手，顺带记 TCP 拨号时间为延迟；拨号延迟超阈值直接跳过、不做 TLS 握手。
- 延迟上限按地区分设（均可改）：亚洲 180ms、美国 250ms、欧洲 300ms；扫时按 IP 实测机房的地区取对应阈值判定。
- 机房按地区分组、默认收起（亚洲 / 美国 / 欧洲三行，每行含机房数与延迟阈值），点开选具体机房。
- 大数扫描自动分批：500 个一批，批间隔默认 60 秒（可选 30 / 60 / 120 秒），后台跑；每批扫完记进黑名单。
- 已扫黑名单：扫过的 IP 自动积累（按 IP 记，不按端口），存浏览器 localStorage；选段时先过滤黑名单再扫，显示「这段共 X 个、黑名单已过滤 Y 个、本次将扫 Z 个」；按国家分组、可导出 .txt（可单导一国，没机房信息的归「未知」）；一键清空。
- 丢包率不设参数：第一轮没有丢包率；丢包率在池子精确复测（3 轮）时得出，只在池子里显示为一列数据，不自动过滤，手动删除丢包高的 IP。
- 实时日志：前端日志面板轮询本地代理的 `GET /logs`（1–2 秒刷新），显示开始、每批进度、错误原因、汇总，错误标红；需本地代理支持 `/logs`。

### 裂变

- 在优选池里勾 IP，点「裂变」；或直接粘贴 IP（一行一个，可带端口；粘贴 TXT 导出格式自动去掉 `#` 注释）。
- 模式：每协议 1 个 IP（评级最高优先）或每协议全部 IP（上限 200 条）。
- 前缀输入（默认「裂变」，可改）。
- 原生节点单独保存、可自定义命名（粘贴节点链接解析后保存，选原生节点作裂变模板；存浏览器本地，因含节点凭证不进 KV）。
- 点生成直接出 4 个客户端的订阅链接 + 二维码（V2Ray、Clash、sing-box、Shadowrocket，二维码直接显示）；sing-box 去掉 xhttp 与 VLESS 加密层节点。
- 命名：`前缀|地区|协议|ALPN`（如 `裂变|日本|VLESS XHTTP|H3`；没有 ALPN 时不显示最后一段）；地区按 IP 机房自动写国家名，没有机房信息写「未知」。

### 订阅

- 一次裂变生成一个命名条目（一个订阅文件），里面含 4 个客户端的订阅链接和二维码，支持手动删除管理。
- 订阅名称输入框，默认前缀 + 日期，可改；列表里显示该名。
- 订阅包存于 KV（`sub:<id>`，单包 500KB 上限）；删除条目即删除 KV 里的对应 key。

## 架构

- 前端：React + Vite + Tailwind CSS，iOS 风格（大圆角卡片、分组列表、分段控制器）。
- 部署：Cloudflare Pages（GitHub 仓库自动部署）。
- 后端：Pages Functions + KV（绑定名 `IP_KV`）。
- 本地代理：Go 小服务（默认 `127.0.0.1:13335`，占用自动 +1 至 13344），负责扫描、探针、延迟、测速；v2 另需代理支持 `GET /logs`（实时扫描日志）。
- 测速地址：`https://speed.ahstshu.eu.cc/speedtest-100mb.bin`（自家 R2 100MB 文件，不限流；6 秒窗口读数；speed.cloudflare.com 测 30 个左右就限流，已弃用；自家 Pages 的 20MB 文件太小、测不准，也已停用）。

## 部署

### 1. Cloudflare KV

- Cloudflare Dashboard → Workers & Pages → KV → Create a namespace（例如 `IP_KV`）。

### 2. 连接 GitHub 并部署

- Cloudflare Dashboard → Workers & Pages → Create application → Connect to Git → 选择本仓库。
- 构建设置：
  - Framework preset：无
  - Build command：`npm run build`
  - Build output directory：`dist`
- 点 Save and Deploy。

### 3. 配置环境变量与 KV 绑定

- Pages 项目 → Settings → Environment variables（Production），添加：
  - `LOGINPW`：后台登录密码。
  - `JWT_SECRET`：一长串随机字符（会话安全）。
  - `APITOKEN`：订阅链接用的随机字符。
- Settings → Functions → KV Namespace Bindings，添加：
  - Variable name：`IP_KV`
  - KV namespace：步骤 1 创建的那个。
- 点 Save，回到 Deployments → Retry deployment 重新部署。

## 使用

1. 启动本地代理（Go，默认端口 13335）。
2. 打开 Pages 网址，登录。
3. 在「更多」里填探针域名（全局设置，换节点/域名时改）。
4. 「发现新 IP」里点「扫一段」，合格 IP 自动进优选池并自动测速。
5. 在优选池里勾 IP，点「裂变」，生成订阅；或在「订阅」列表里管理已生成的订阅。

## 目录结构

```
package.json / vite.config.ts / tsconfig.json / wrangler.toml / index.html
src/
  App.tsx / main.tsx / index.css
  api/index.ts
  components/  ConfirmDialog / Discover / FissionPanel / Login / PoolTable / ScanLogPanel / SubList / Toast
  utils/  blacklist / colo / fission / localAgent / pool / rating / scanner / settings
functions/api/  _middleware / cf_ips / login / results / sources / sub / third_party_ips
public/
  img/logo.svg
  speedtest-20mb.bin
  flags/  国家旗标
local-agent/  旧 Node 本地代理源码（v2 前端仍保留 15888 端口兼容探测）
```

## KV 里的数据

- 优选池：`scene:优选池`；自定库：`scene:<库名>`；订阅包：`sub:<id>`；IP 段：`CF_IPS_DATA`；第三方源：`third_party_sources`。v2 沿用全部旧数据，不用清。

## 注意

- 扫描、探针、延迟、测速只测本地到 CF 边缘，不到 VPS；探针验的是边缘认不认你的节点域名。
- 本地代理与前端是分开的：仓库上传只更新前端；代理更新要覆盖 main.go + 重新编译 + 重启 exe。
- 测速文件 30MB 版（`speedtest-30mb.bin`）不在仓库里（Pages 单文件上限 25MB，放不上去），要用走 R2。

---
仅用于个人学习和研究。请勿将优选 IP 用于违反 Cloudflare 服务条款和法律法规的活动。
