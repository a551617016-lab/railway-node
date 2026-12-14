# Railway 免费节点（VLESS over WebSocket）

零依赖 Node 应用。死线：实际消费 0 元、不绑卡、不选付费方案；试用额度耗尽/要求绑卡时立刻停。

## 路由
- `GET /` → `ok`
- `GET /sub` → base64 订阅（两条 vless 链接：美国加利福尼亚机房 / 新加坡机房）
- `WS /ws` → VLESS（TCP）over WebSocket，UUID 校验后转发

## 环境变量（Railway 每个服务都要设）
| 变量 | 说明 |
|---|---|
| `UUID` | VLESS 用户 UUID，两服务设同一个（本地生成存 `.uuid.local`，不进仓库） |
| `DOMAIN_US` | 美国服务公开域名，如 `xxx.up.railway.app` |
| `DOMAIN_SG` | 新加坡服务公开域名 |
| `PORT` | Railway 自动注入；本地默认 8080 |

## 部署步骤（GitHub 登录 Railway，不绑卡）
1. 本目录推到 GitHub 公开仓库（`.uuid.local` 已被 .gitignore 排除）。
2. railway.app 用 GitHub 登录，选试用（Trial，30 天 / $5），**不绑卡、不选付费方案**；若强制绑卡立刻停并报告。
3. New Project → Deploy from GitHub repo，建第一个服务，Region 选 **US West（California）**。
4. 同一项目再加一个服务（同一仓库），Region 选 **Southeast Asia（Singapore）**。
5. 两服务各在 Settings → Networking → Generate Domain，目标端口填应用监听端口（Railway 注入的 `PORT`，本地口径 8080）。
6. 两服务都设环境变量 `UUID` / `DOMAIN_US` / `DOMAIN_SG`（域名用上一步生成的），等自动重新部署。
7. 验收：访问 `https://<域名>/` 返回 `ok`；解码 `https://<域名>/sub` 确认两条链接；客户端导入后测出口 IP 与城市（美国服务应为加利福尼亚、新加坡服务应为新加坡）。
8. 交付：订阅地址 `https://<任一域名>/sub` + 该地址的二维码，扫码一次导入两节点。

## 本地运行
```bash
UUID=$(cat .uuid.local) node server.js
curl localhost:8080/        # ok
curl localhost:8080/sub | base64 -d
```
