# Linux：单用户 systemd 部署

仅适用于允许在这台设备上使用的个人授权。运行代理的用户可以接触其凭据；不适合不可信的共享主机。代理只供**同机**应用使用。不要把端口映射到公网。

1. 将检出目录放在 `~/cannbot-chat-proxy`。先运行 `node -v`、`command -v node`、`npm test`。模板假定 `/usr/bin/node` 为 Node.js 24，如不一致请先调整 [用户服务文件](cannbot-chat-proxy.service) 中的绝对路径。服务不会加载交互 shell 的版本管理器。
2. 在可信的 Bash 终端执行以下初始化命令。凭据目录必须尚不存在。输入 VK 时不回显，生成的独立本机 Key 只在交互终端显示，提供给本机客户端。不要录屏或复制到聊天。

```bash
(
  set -eu
  set +x
  umask 077
  dir="$HOME/.config/cannbot-chat-proxy"
  mkdir -p "$HOME/.config"
  mkdir -m 700 "$dir"
  read -rs -p 'Your authorized VK: ' vk </dev/tty
  printf '\n' >/dev/tty
  test -n "$vk"
  printf '%s' "$vk" > "$dir/vk"
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > "$dir/local-key"
  chmod 600 "$dir/vk" "$dir/local-key"
  printf 'Local client key: %s\n' "$(<"$dir/local-key")" >/dev/tty
)
```

3. 切到项目根目录，检查真实目录。此步骤会向上游认证。可以在服务模板中通过 `CANNBOT_MODELS` 仅开放自己需要的模型。确认无同名现有单元后再安装：

```bash
cd ~/cannbot-chat-proxy
node --use-system-ca start.mjs --service --catalog
mkdir -p ~/.config/systemd/user
install -m 600 deploy/cannbot-chat-proxy.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now cannbot-chat-proxy.service
systemctl --user status cannbot-chat-proxy.service
```

4. 等待日志显示 `Ready`。使用同机客户端配置 `http://127.0.0.1:8787/v1`，填写本机 Key。`GET /health` 只验存活，未授权的 `GET /v1/models` 应返回 401。用客户端实际测试短回复。建议只添加一个独立的可选供应商，保留原默认路由。用户服务能否在退出登录后或机器重启时运行取决于主机的用户服务策略；此项目不改登录策略。

### 更新与回滚

先停止服务，再由授权用户替换对应的私密文件，保持属主和 0600 权限。变更服务文件需重新安装并执行 `daemon-reload`。更换本机 Key 后同步更新客户端。

```bash
systemctl --user disable --now cannbot-chat-proxy.service
rm -- "$HOME/.config/systemd/user/cannbot-chat-proxy.service"
systemctl --user daemon-reload
```

从客户端移除新增供应商。确认不再需要后，单独清理凭据目录和检出目录。删除本机文件不等于撤销上游授权。
