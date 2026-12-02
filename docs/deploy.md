# 服务器 SSH 连接与部署流程

> 记录本地 Windows 连接生产服务器、推送文件、部署更新的完整方法。
> 最后更新：2026-08-11（轮播更新部署验证通过）

> 📌 本文件为个人参考文档，**不入库**（git 忽略/不提交），仅本地查看。

---

## 一、连接方式总览

| 项目 | 内容 |
|------|------|
| 连接工具 | **plink.exe / pscp.exe**（PuTTY 命令行套件，单文件免安装） |
| 认证方式 | **密码认证**（无私钥文件；hostkey 指纹防中间人） |
| 服务器地址 | `47.121.137.131` |
| 登录账号 | `root` |
| 密码 | `【SSH密码不落地】`（部署时向用户索取，勿写入本文档） |
| hostkey 指纹 | `SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A` |
| 站点域名 | `https://anime.leesystem.xyz`（vhost 域名，见下方 curl 坑） |
| 部署目录 | `/home/www/ai-anime/` |
| 上传暂存目录 | `/home/www/ai-anime/deploy/` |

### 工具位置（本地）

```
C:\Users\Administrator\AppData\Local\Temp\opencode\plink.exe   （执行远程命令）
C:\Users\Administrator\AppData\Local\Temp\opencode\pscp.exe    （推送/拉取文件）
```

> ⚠️ 工具在用户 Temp 目录（`C:\Users\ADMINI~1\AppData\Local\Temp\opencode` = `C:\Users\Administrator\AppData\Local\Temp\opencode`，短路径写法在 PowerShell 中等价）。
> 若 Defender 对从 Temp 运行 plink/pscp 报启发式拦截，可将两个 exe 移入固定目录并加白名单。

**没有私钥文件**——当前方案是「密码 + hostkey 指纹」。hostkey 相当于服务器公钥指纹，`-batch` 模式下 PuTTY 首次连接会校验，用 `-hostkey` 参数显式提供后免交互，不再有「是否信任此主机」的确认弹窗。

---

## 二、PowerShell 封装

每次命令都带全参数太长，建议在 PowerShell 会话中先定义变量（写入 `$PROFILE` 或每次会话开头执行）：

```powershell
$env:PLINK = "C:\Users\Administrator\AppData\Local\Temp\opencode"
$SSH_ARGS = @('-ssh', '-pw', '【SSH密码不落地】', '-batch', '-hostkey', 'SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A', 'root@47.121.137.131')
```

---

## 三、基础命令

### 1. 执行远程命令（plink）

```powershell
# 单条命令
& "$env:PLINK\plink.exe" -ssh -pw "【SSH密码不落地】" -batch -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" root@47.121.137.131 "pm2 status"

# 多条命令（用 ; 或 && 连接）
& "$env:PLINK\plink.exe" -ssh -pw "【SSH密码不落地】" -batch -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" root@47.121.137.131 "cd /home/www/ai-anime && ls backend/dist/src/main.js && pm2 restart ai-anime-backend --update-env"
```

### 2. 推送本地文件到服务器（pscp）

```powershell
# 单文件上传到指定目录
& "$env:PLINK\pscp.exe" -pw "【SSH密码不落地】" -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" "本地路径\file.zip" root@47.121.137.131:/home/www/ai-anime/deploy/

# 多文件一次上传
& "$env:PLINK\pscp.exe" -pw "【SSH密码不落地】" -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" "a.zip" "b.zip" root@47.121.137.131:/home/www/ai-anime/deploy/
```

### 3. 从服务器拉取文件（pscp）

```powershell
& "$env:PLINK\pscp.exe" -pw "【SSH密码不落地】" -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" root@47.121.137.131:/home/www/ai-anime/backend/logs/out.log "本地保存路径\"
```

> ⚠️ **pscp.exe 路径注意**：pscp 也在 Temp\opencode 目录，与 plink 相同（上面直接用 `$env:PLINK\pscp.exe`）。

---

## 四、完整部署流程（前端 + 后端）

以 2026-08-11 轮播更新部署为例，五步走：

### 第 1 步：本地编译

```powershell
# 后端（必须裸跑，勿接管道；PowerShell 管道会杀掉 node 进程导致 dist 不更新）
cd C:\Users\Administrator\Desktop\AI-Anime\backend
npx tsc

# 前端
cd C:\Users\Administrator\Desktop\AI-Anime\frontend
npm run build
```

### 第 2 步：本地打包 zip

```powershell
# zip 内容 = dist 目录里的文件（不是 dist 包裹层！服务器解压到 frontend/dist / backend/dist）
Compress-Archive -Path "C:\Users\Administrator\Desktop\AI-Anime\backend\dist\*" -DestinationPath "C:\Users\Administrator\AppData\Local\Temp\opencode\deploy\backend.zip" -Force
Compress-Archive -Path "C:\Users\Administrator\Desktop\AI-Anime\frontend\dist\*" -DestinationPath "C:\Users\Administrator\AppData\Local\Temp\opencode\deploy\frontend.zip" -Force
```

> ⚠️ PowerShell `Compress-Archive` 生成的 zip 用反斜杠分隔路径，服务器 unzip 会 warning 但解压结果正常——**服务器端必须用「双保险」unzip**（见第 4 步）。

### 第 3 步：上传

```powershell
& "$env:PLINK\pscp.exe" -pw "【SSH密码不落地】" -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" `
  "C:\Users\Administrator\AppData\Local\Temp\opencode\deploy\backend.zip" `
  "C:\Users\Administrator\AppData\Local\Temp\opencode\deploy\frontend.zip" `
  "C:\Users\Administrator\AppData\Local\Temp\opencode\部署脚本.sh" `
  root@47.121.137.131:/home/www/ai-anime/deploy/
```

### 第 4 步：服务器端部署脚本（先写脚本文件再上传执行，勿用 plink 拼长命令）

```bash
#!/bin/bash
cd /home/www/ai-anime
# 前端：备份旧 dist → 新建 → 解压（unzip 双保险，防 PowerShell zip 的 backslash warning 返回非零中断脚本）
rm -rf frontend/dist_bak && mv frontend/dist frontend/dist_bak
mkdir -p frontend/dist
unzip -o -q deploy/frontend.zip -d frontend/dist 2>/dev/null || unzip -o -q deploy/frontend.zip -d frontend/dist
echo "FRONTEND_OK"
# 核对前端 JS hash 与本地构建一致（关键验证！）
ls frontend/dist/assets/ | grep -E "index-|Generate-|History"
# 后端：同上
rm -rf backend/dist_bak && mv backend/dist backend/dist_bak
mkdir -p backend/dist
unzip -o -q deploy/backend.zip -d backend/dist 2>/dev/null || unzip -o -q deploy/backend.zip -d backend/dist
echo "BACKEND_OK"
ls backend/dist/src/main.js
# 重启后端
pm2 restart ai-anime-backend --update-env
sleep 4
pm2 status | grep -E "ai-anime|online|errored"
# 重启后 4 秒内可能 502（node 还在初始化），等 8~10 秒再复测
curl -s -o /dev/null -w "api_health=%{http_code}\n" https://anime.leesystem.xyz/api/user/profile --insecure --resolve anime.leesystem.xyz:443:127.0.0.1
curl -s -o /dev/null -w "front_root=%{http_code}\n" https://anime.leesystem.xyz/ --insecure --resolve anime.leesystem.xyz:443:127.0.0.1
# 清理服务器上的 zip（不留冗余）
rm -rf deploy/backend.zip deploy/frontend.zip
```

执行：
```powershell
& "$env:PLINK\plink.exe" -ssh -pw "【SSH密码不落地】" -batch -hostkey "SHA256:YMX2Ho7DAFSl8UHClUltF8gOWe/cm3IPAlotP8Ghc5A" root@47.121.137.131 "cd /home/www/ai-anime/deploy && chmod +x 部署脚本.sh && bash 部署脚本.sh"
```

### 第 5 步：验证（三查）

1. **前端 hash 核对**：`deploy` 脚本输出里 `index-XXX.js` 必须与本地 `frontend\dist\assets\` 的 hash 完全一致。
2. **API 冒烟**（注意 curl 必须 `--resolve` 带域名，否则 IP 直连 404）：
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" https://anime.leesystem.xyz/api/user/profile --insecure --resolve anime.leesystem.xyz:443:127.0.0.1   # 期望 401（无 token）
   curl -s -o /dev/null -w "%{http_code}\n" https://anime.leesystem.xyz/api/generate/tasks --insecure --resolve anime.leesystem.xyz:443:127.0.0.1  # 期望 401
   ```
3. **Playwright 生产功能测试**（可选项，改动大时做）：
   ```powershell
   # 脚本模式：本地跑 Playwright 连生产站点；测试脚本放 Temp\opencode
   $env:NODE_PATH = "C:\Users\Administrator\Desktop\AI-Anime\backend\node_modules"
   node C:\Users\Administrator\AppData\Local\Temp\opencode\test-prod-xxx.js
   ```

---

## 五、数据库连接（服务器内）

```bash
# 应用库用户（root 在生产被拒）
mysql -uai_anime -p【生产MySQL密码不落地】 ai_anime -e "SELECT COUNT(*) FROM users;"

# Redis（业务库是 db 5，验证码注入测试用）
redis-cli -n 5 SET "email_code:test@test.com" "778899|$(($(date +%s%3N)+300000))" EX 300
# 清注册限流（测试前）
redis-cli -n 5 --scan --pattern "reg_ip:*" | xargs -r redis-cli -n 5 del
```

---

## 六、注意事项与历史教训（血泪总结）

1. **PowerShell 与 plink 双层转义必炸**：含中文/引号/`$` 的远程命令一律写成脚本文件（或临时 .sh）pscp 上传后执行，不要拼在命令行里。
2. **plink 超时 ≠ 远程命令结束**：本地超时被杀后，远程 node/chromium 可能还活着——立即补一条 `pkill -f 脚本名` 清理。
3. **远程跑耗资源/下载任务必须自带硬退出**：脚本开头 `setTimeout(() => process.exit(1), 60000)`，所有 fetch/axios 带超时；**别在服务器上跑下载大视频的测试**。
4. **生产 curl 必须 `--resolve anime.leesystem.xyz:443:127.0.0.1`**（或 `-H "Host: ..."`），否则 IP 直连落到默认站点全 404。
5. **重启后先等 8~10 秒再测 API**（node 初始化，4 秒时可能 502 假象）。
6. **unzip 双保险**（`unzip -o -q x.zip 2>/dev/null || unzip -o -q x.zip`），脚本别用 `set -e` 包 unzip 步骤。
7. **前端 hash 必须核对**：解压 warning 不代表解压失败，以 grep 出来的 JS 文件名与本地一致为准。
8. **发信测试铁律**：任何 send-code/真实 SMTP 发信必须用户同意 + 真实邮箱；测试注册一律 Redis 注入验证码。
9. **每 IP 每日注册限 2 个**：测试脚本注册前先清 `reg_ip:*` 键。
10. **登录响应是 `{access_token, user}`**，不是 `token`（Playwright 脚本注入 localStorage 时注意）。

---

## 七、常用排查命令

```bash
pm2 status                    # 进程状态（ai-anime-backend 必须 online）
pm2 logs ai-anime-backend --lines 50   # 看后端日志
pm2 logs ai-anime-backend --err --lines 30   # 看错误（stderr）
ls /home/www/ai-anime/backend/output/ | wc -l   # 产物文件数
free -m                       # 内存
df -h /                       # 磁盘
curl -s http://127.0.0.1/api/user/profile -H "Host: anime.leesystem.xyz" -o /dev/null -w "%{http_code}\n"  # 本机直测
```


## 八、SEO 静态文件与 nginx 加固（2026-12-01）

### 为什么必须写进 public/ 而不是手工丢 dist/

`frontend/public/` 下的文件 Vite 会原样拷进 `dist/`，所以 `sitemap.xml`、`robots.txt`、
`google9db0f0bc2f873299.html` 都随每次部署自动存在。直接丢进服务器 `frontend/dist/` 的话，
下次 `mv dist dist_bak` 换目录就没了 —— GSC 验证和 sitemap 会静默失效。

### 关键陷阱：try_files 让「不存在」看起来像「存在」

主 vhost 有

```nginx
location / { try_files $uri $uri/ /index.html; }
```

实测：`/sitemap.xml中文`、`/https://anime.leesystem.xyz/sitemap.xml`、`/no-such-file-xyz`
**全部返回 200 + index.html**。所以：

- 验证静态文件**绝不能只看状态码**，必须核对 `Content-Length` + `SHA256`
- Google 因此会把「文件不存在」报成 **"Sitemap could not be read"**（抓取成功、解析失败），
  而不是真实的 not found —— 排障方向会被完全带偏

### 加固片段

仓库：`ops/nginx/seo-hardening.conf`
服务器：`/www/server/panel/vhost/nginx/extension/anime.leesystem.xyz/seo-hardening.conf`

```nginx
location = /robots.txt  { try_files $uri =404; }
location = /sitemap.xml { try_files $uri =404; }
```

放 extension 目录的理由：主 vhost 第 18 / 151 行都有
`include .../extension/anime.leesystem.xyz/*.conf;`，所以

1. 一个片段同时生效于 :80 和 :443 两个 server 块
2. **宝塔面板重写主 vhost（改 SSL、伪静态等）时不会丢**
3. 主 vhost 可以完全不碰（本次实测 mtime 仍是 2026-10-13）
4. 回滚只需删文件 + reload

`location =` 是最高优先级匹配，与块顺序无关，也压得过宝塔的 `~*` 敏感文件正则。

### 改 nginx 配置的固定动作

```bash
NGX=$(command -v nginx || echo /www/server/nginx/sbin/nginx)
cp -p "$CONF" "$CONF.bak-$(date +%Y%m%d-%H%M%S)"   # 先备份
"$NGX" -t                                          # 语法必须过，不过就别 reload
"$NGX" -s reload                                   # reload，不要 restart
```

`nginx -s reload` 保留 master 进程（实测 etime 40 天未断），pm2 与在线用户都不受影响；
restart 会断连接。

### 验证清单（本次全部实测通过）

- 真文件仍 200 且 SHA 与本地一致
- 把 dist 里的文件改名 <1 秒 → 返回 **404**（证明 =404 分支真的生效），恢复后 SHA 一致
- SPA 路由 `/drama`、`/comic-studio` 仍 200 + index.html（前端路由没被打坏）
- 公网复核，不是只在服务器本机 curl

### 已知未覆盖

`location =` 只匹配精确路径，**拼错 URL 仍会拿到 200 + index.html**。加固解决的是
「文件缺失被伪装成存在」，防不住人为提交错地址。


### www → 裸域 301（待 DNS，尚未部署）

`ops/nginx/www-301.conf` 已备好但**没有上生产**。实测 `www.anime.leesystem.xyz`
目前 A / AAAA / CNAME 全部无记录，放进去不会被任何请求命中，只会白做一次 reload。

两个必须注意的技术点：

1. **放置目录不同于 12-01 的 SEO 加固片段。** 那是 `location` 指令，放
   `/www/server/panel/vhost/nginx/extension/anime.leesystem.xyz/*.conf`（该 include
   位于 `server {}` 内部）。本文件是完整的 `server` 块，放进 extension 目录会直接
   语法错误，必须单独放 `/www/server/panel/vhost/nginx/www-301.conf`。
2. **只监听 :80 是刻意的。** 现有证书只覆盖裸域，给 www 配 `listen 443 ssl`
   会在 TLS 握手阶段就失败（用户看到安全警告而不是重定向），比不配更糟。

启用步骤（DNS 加好后）：

```bash
# 1. 确认 DNS 已生效
dig +short www.anime.leesystem.xyz          # 应返回 47.121.137.131
# 2. 上传并校验
scp ops/nginx/www-301.conf root@47.121.137.131:/www/server/panel/vhost/nginx/
nginx -t                                     # 必须通过再 reload
nginx -s reload
# 3. 验证（注意 www 的 https 仍会证书失败，这是预期）
curl -sI http://www.anime.leesystem.xyz/ | head -3   # 期望 301 → https://anime.leesystem.xyz/
```

回滚：删掉 `/www/server/panel/vhost/nginx/www-301.conf` 后 `nginx -s reload`。
