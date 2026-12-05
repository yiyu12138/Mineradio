# Mineradio NAS

> 本项目基于 Mineradio 二次修改，主要增加 NAS / WebDAV 音乐库与串流播放能力。

Mineradio NAS 是一个面向 Windows 的桌面沉浸式音乐播放器。它保留粒子视觉、歌词舞台、3D 歌单架和桌面模式，同时把本地音乐与 NAS 音乐统一到一个曲库里，适合把音乐放在群晖、威联通、飞牛或 Nextcloud 上的用户。

## 功能

- **NAS / WebDAV 音乐库**：直接读取 NAS 目录，按需串流播放，不复制音频文件
- **本地音乐**：支持单曲、文件夹批量导入，自动读取标签、封面和内嵌歌词
- **统一队列**：本地歌曲与 NAS 歌曲可以混合播放，重启后恢复上次队列
- **歌词**：支持内嵌歌词、同目录 `.lrc` 文件、自定义歌词与时间轴偏移
- **视觉效果**：粒子舞台、歌词舞台、节奏镜头、封面粒子与 3D 歌单架
- **桌面模式**：普通窗口、沉浸模式和桌面壁纸模式
- **平台接入**：支持网易云、QQ 音乐、酷狗、汽水音乐等账号与搜索能力
- **本机存储**：登录态、播放记录、封面、歌词和曲库索引只保存在本机

## 下载与安装

**推荐从 GitHub Releases 下载：**

**[下载 Mineradio-2.2.0-Setup.exe](https://github.com/yiyu12138/Mineradio/releases/download/v2.2.0/Mineradio-2.2.0-Setup.exe)**（约 104 MB）

也可以使用仓库内的副本：[dist/Mineradio-2.2.0-Setup.exe](./dist/Mineradio-2.2.0-Setup.exe)。该副本使用 Git LFS 存储；如果克隆后文件只有几百字节，请安装 Git LFS 并执行 `git lfs pull`。

安装说明：

1. 运行 `Mineradio-2.2.0-Setup.exe`，按向导完成安装。
2. 安装程序会创建桌面快捷方式和开始菜单入口。
3. 安装包未做商业代码签名，Windows SmartScreen 可能提示“未知发布者”。确认文件来自本仓库后，可点击“更多信息”再选择“仍要运行”。
4. 如果浏览器提示保留文件，请在下载列表中选择“保留”或“仍要保留”。

> 不要使用 `win-unpacked` 目录代替安装包；正式分发请使用 `dist/Mineradio-2.2.0-Setup.exe`。

## 快速开始

1. 启动 Mineradio NAS，点击启动页进入主界面。
2. 点击顶部“导入”按钮：
   - 选择“单曲文件”或“多曲文件夹”导入本地音乐；
   - 选择“NAS 音乐库”连接 WebDAV。
3. 在首页或队列中点击歌曲开始播放。
4. 右键歌单区域可以打开 3D 歌单架，查看当前队列。

## 连接 NAS（WebDAV）

### 1. 在 NAS 上开启 WebDAV

不同系统的入口大致如下：

- **群晖 Synology**：套件中心安装并启用 WebDAV Server
- **威联通 QNAP**：控制台 → 网络和文件服务 → WebDAV
- **飞牛 fnOS**：在应用或共享设置中启用 WebDAV
- **Nextcloud**：使用 `https://你的域名/remote.php/dav/files/用户名/` 作为地址
- **其他 NAS**：确认已启用 WebDAV，并准备好账号、密码和端口

### 2. 在 Mineradio NAS 中填写连接

1. 打开“导入 → NAS 音乐库”，或点击首页“连接 NAS”。
2. 填写名称、WebDAV 地址、用户名和密码。
3. NAS 使用自签名 HTTPS 证书时，勾选“允许自签名 HTTPS 证书”。
4. 先点“测试连接”，确认返回成功。
5. 点“保存并扫描”，等待目录扫描完成。
6. 点“播放曲库”，NAS 曲目会载入当前队列。

地址示例：

```text
https://192.168.1.10:5006/music/
http://192.168.1.10:5005/music/
https://nas.example.com/remote.php/dav/files/yourname/Music/
```

### 3. 支持的内容

| 项目 | 说明 |
| --- | --- |
| 音频格式 | MP3、FLAC、WAV、OGG、M4A、AAC、OPUS |
| 封面 | 同目录下的 `cover`、`folder`、`front`、`albumart`、`album`、`poster` 等图片 |
| 歌词 | 与音频同名的 `.lrc` 文件 |
| 认证 | HTTP Basic Auth；支持匿名访问 |
| 传输 | 支持 Range 请求，可拖动进度，不会把整首歌曲下载到本机 |
| 数量上限 | 单次扫描最多 20000 首歌曲、4000 个目录 |

### 4. 扫描与离线说明

- 扫描只读取 WebDAV 目录结构和文件元信息，不下载音频内容。
- NAS 曲目会写入本机曲库索引，下次启动自动恢复。
- NAS 离线时，对应曲目仍会显示，但播放会失败；重新连接 NAS 后刷新扫描即可。
- 修改 NAS 上的文件后，建议在 NAS 连接卡片上点“重新扫描”。

## 常见问题

### 测试连接返回 401

检查用户名和密码，确认 NAS 账号有目标目录的读取权限。部分 NAS 需要单独给 WebDAV 服务授权。

### 测试连接返回 404

地址不正确，或者 WebDAV 服务没有开启。注意地址通常需要以共享目录结尾，例如 `/music/`。

### 浏览到了目录，但没有歌曲

确认音乐文件是受支持的格式，并且位于填写的根目录或其子目录中。扫描会跳过 `@eaDir`、`#recycle`、`$RECYCLE.BIN`、`System Volume Information` 等系统目录。

### 自签名证书报错

勾选“允许自签名 HTTPS 证书”。该选项只影响当前 NAS 连接，不会关闭系统全局的证书校验。

### NAS 只支持 Digest 认证

当前版本使用 Basic Auth。如果 NAS 只开启 Digest，请改用支持 Basic Auth 的 WebDAV 服务，或在 NAS 上开启 Basic 认证。

### 播放卡顿或拖动进度失败

确认 NAS 与电脑在同一局域网，优先使用有线网络；同时检查 NAS 是否对 WebDAV 做了限速。播放依赖 Range 请求，服务器需要支持 `Range: bytes=...`。

## 本地音乐

点击“导入”后可以：

- 导入单个音频文件并立即播放
- 选择整个文件夹批量导入
- 为当前歌曲上传自定义封面
- 拖放音频或封面到窗口

本地曲库会保存到用户数据目录，重启后自动恢复。源文件被移动或删除后，对应曲目会标记为失效。

## 数据与隐私

- 用户数据目录：`%APPDATA%\Mineradio`
- NAS 连接与索引：`webdav-library.json`
- 本地曲库索引：`local-music-library.json`
- WebDAV 密码使用 Electron `safeStorage` 加密后保存，不会上传到任何服务器
- 登录 Cookie、搜索历史、自定义封面与歌词只保存在本机
- 本仓库不包含任何用户数据、Cookie、曲库索引或密码

## 开发

环境要求：Node.js 20+、npm、Windows 10/11。

```bash
npm install
npm start
```

构建 Windows 安装包：

```bash
npm run build:win
```

产物位于 `dist/`：

```text
dist/Mineradio-2.2.0-Setup.exe
```

只构建免安装目录：

```bash
npm run build:win:dir
```

### 目录结构

```text
desktop/        Electron 主进程、预加载脚本与本地曲库模块
public/         渲染层页面、样式、可视化与播放逻辑
server.js       本地 HTTP 服务与平台接口
build/          安装包资源与构建脚本
docs/           项目文档与素材
dist/           构建产物（安装包）
```

### WebDAV 实现

- 通过 `PROPFIND`（Depth: 1）递归读取目录
- 通过 `mineradio-webdav://` 自定义协议在渲染层播放
- 主进程负责 Basic Auth、TLS 校验选项、Range 转发与重定向保护
- 曲目 ID 由服务器 ID 与文件 URL 哈希生成，索引保存在本机

## 版本

当前版本：`2.2.0`

构建日期：2026-12-05

## 许可证

本项目采用 GPL-3.0 授权，详见 [LICENSE](./LICENSE)。第三方依赖和第三方服务分别遵循其各自授权与服务条款。
