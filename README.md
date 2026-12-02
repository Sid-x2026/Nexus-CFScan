# Nexus-CFScan v2（优选池 + 流水线）

> v2 推倒重做：主界面是「优选池」（IP、机房、延迟、速度、抖动、丢包率、综合评级），扫到的合格 IP 自动进池、自动测；「发现新 IP」一键扫一段；裂变一次生成一个订阅包（V2Ray / Clash / sing-box / Shadowrocket，含二维码）。场景容器、手动「保存到库」「转移」、四个分开的测试按钮已砍掉。
>
> 部署方式不变：GitHub + Cloudflare Pages，KV 绑定 `IP_KV`。上传本仓库全部文件即可；另请按 `DELETION-LIST.md` 删除旧版残留文件（`functions/api/getips.ts`、`src/components/ApiDocs.tsx` 等）。
>
> 本地代理（Go，默认端口 13335）另行提供；v2 前端另需代理支持 `GET /logs`（实时扫描日志）。

---

# 私人优选IP管理

## 更新日志 (2026-08-30)

-   **增加本地测速兜底**: 纯网页测速受浏览器机制限制（DNS解析问题）影响，时不时无法使用。为此新增本地测速程序，在网页测速不可用时自动兜底，保证能够继续使用。

## 简介 (Introduction)
一个帮你自建 Cloudflare 优选 IP/域名 库的小工具，

-   **网页+本地**: 不用下载和安装任何客户端软件。只要有浏览器就能测出优选IP。（鉴于网页测速不稳定，加入本地程序兜底）。
-   **私人IP库**: 用这个工具，测出来的都是你自己的，干净、高速，不怕 IP 被滥用导致连不上或被封。
-   **多场景管理**: 家里、公司、手机流量，网络环境不一样，好用的 IP 也不一样。你可以给不同场景建个分组，比如“公司摸鱼专用”、“回家看片专用”。
-   **订阅API**: 生成一个订阅链接。带参数筛选，配合其他工具使用，以后就不用手动换 IP 了。这边测速更新了，那边自动就用上最新。


## 部署教程 (Deployment Guide)
可以克隆到本地后安装相关依赖，本地启动服务测试正常后，执行deploy命名部署。
推荐使用 GitHub + Cloudflare Pages 的方式进行全自动部署。


### 步骤 1: Fork 本项目到你的 GitHub

### 步骤 2: 在 Cloudflare 创建所需服务

在部署之前，我们需要在 Cloudflare 上创建一个用于存储数据的 KV 存储空间。 

-   登录 Cloudflare Dashboard。
-   在右侧菜单中选择 `Workers & Pages` -> `KV`。
-   点击 `Create a namespace`，输入一个名称（例如 `IP_KV`），然后创建。
### 步骤 3: 连接 GitHub 并部署
-   在 Cloudflare Dashboard，进入 `Workers & Pages`。
    -   点击 `Create application(创建应用程序)`  -> `想要部署 Pages？开始使用` -> `Connect to Git(导入现有 Git 存储库)` 。
-   选择你刚刚 Fork 的仓库，点击 `Begin setup`（开始设置）。
-   **配置构建设置 (非常重要):**
    -   **Project name (项目名称)**: 随便起个你喜欢的名字。
    -   **Production branch (生产分支)**: 保持 `main` 或 `master` 不变。 
    -   **Framework preset(框架预设)**: 选择 `无`。
    -   **Build command(构建命令)**: 确保这里是 `npm run build`。 
    -   **Build output directory(构建输出目录)** : 确保是 `dist`。 
-   点击 `Save and Deploy（保存并部署）`。Cloudflare 会开始第一次构建，这次构建**可能会失败或者不完整**，因为我们还没配置环境变量和 KV，别急，继续下一步。

### 步骤 4: 配置项目

等待第一次部署结束后（无论成功失败），进入你新创建的 Pages 项目，点击 `Settings（设置）`。 

#### a. 添加环境变量
-   进入 `Settings（设置）` -> `Environment variables（变量和机密）`。
    -   点击 `Add (添加)`，添加以下三个 **Production** (生产环境) 环境变量，值要换成你自己的，越复杂越好：
    -   `LOGINPW`: 你的后台登录密码。
    -   `JWT_SECRET`: 随便一长串随机字符，用于会话安全。
    -   `APITOKEN`: 订阅链接用的，也随便一长串。

#### b. 绑定 KV 存储 
-   进入 `Settings` -> `Functions`。
-   向下滚动到 `KV Namespace Bindings`，点击 `Add binding`。
    -   **Variable name** (变量名): **必须**填写 `IP_KV`。
    -   **KV namespace** (KV 命名空间): 选择你在 **步骤 2** 创建的那个 KV 命名空间。
-   点击 `Save`。

### 步骤 5: 重新部署，大功告成！

所有配置都完成后，我们需要让配置生效。 ✅

-   回到项目的 `Deployments` 标签页。
    -   找到最新的那条部署记录，点击右边的 `查看详细信息`，选择管理部署-> `Retry deployment` (重试部署)。
-   等待部署流程走完，你的私人优选 IP 管理系统就上线了！

---
# 私人优选IP管理展示
<img width="1807" height="5115" alt="PixPin_2026-08-30_19-36-10" src="https://github.com/user-attachments/assets/46f71523-703e-41e1-b446-734c52d9bf7b" />


&copy; 本系统仅用于个人学习和研究目的，禁止用于任何商业用途。请勿将优选IP用于任何违反Cloudflare服务条款和违反法律法规的活动。 ⚖️
