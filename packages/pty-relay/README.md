# `@ursi/pty-relay`

Node 侧的 PTY 与 WebSocket 中继骨架。启动命令、会话身份和业务生命周期由调用方注入，PTY 本身由 `@ursi/resource-engine` 提供。

## 测试

```sh
npm test
npm run typecheck
npm run test:e2e:device
```

`test:e2e:device` 不会被默认 `npm test` 执行。它会启动真实 HTTP Upgrade，使用真实 `resource-engine.openPty` 验证输入、resize、ping/pong、退出、断开清理和错误处理。

配置远程设备后，会用同一条流程额外验证 SSH agent 上的 PTY：

```sh
URSI_E2E_REMOTE_DEVICE=localhost \
URSI_E2E_REMOTE_SSH_ARGS='["localhost","-o","BatchMode=yes"]' \
npm run test:e2e:device
```

`URSI_E2E_REMOTE_SSH_ARGS` 是完整的 SSH 参数数组，必须包含目标主机名。未配置远程设备时，远程用例显示为跳过，本机用例仍会执行。
