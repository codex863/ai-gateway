# AI Gateway

OpenAI 兼容网关，把上游模型额度（默认 AMD Token Factory）包成自己的 `/v1/chat/completions` 接口。

## 接口

- `GET /` 状态页
- `GET /healthz` 健康检查
- `GET /v1/models` 模型列表
- `POST /v1/chat/completions` 对话（支持 stream）

请求头需要 `Authorization: Bearer <GATEWAY_KEY>`。

## 环境变量

| 变量 | 说明 |
|---|---|
| `UPSTREAM_BASE` | 上游地址，默认 `https://developer.amd.com.cn/radeon/api/v1` |
| `UPSTREAM_KEY` | 上游 API Key（必填） |
| `GATEWAY_KEY` | 本网关的访问密码（留空则不校验） |
| `DEFAULT_MODEL` | 请求未指定 model 时使用，默认 `DeepSeek-V4.1-Flash` |
| `PORT` | 监听端口，默认 10000（Render 会自动注入） |

## 本地运行

```bash
UPSTREAM_KEY=xxx GATEWAY_KEY=yyy node server.js
```

## Docker

```bash
docker build -t ai-gateway .
docker run -p 10000:10000 -e UPSTREAM_KEY=xxx -e GATEWAY_KEY=yyy ai-gateway
```
