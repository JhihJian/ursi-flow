# `@ursi/pty-relay`

Node 侧的 PTY 与 WebSocket 中继骨架。启动命令、会话身份和业务生命周期由调用方注入，PTY 本身由 `@ursi/resource-engine` 提供。

## 测试

```sh
npm test
npm run typecheck
npm run test:e2e:device
```

默认 `npm test` 包含协议单测和 fake engine 普通测试，专门验证 launch 失败、PTY error、注入参数和调用顺序。`test:e2e:device` 不会被默认测试执行，它通过真实 HTTP Upgrade、独立 WebSocket 客户端和真实 `resource-engine.openPty` 验证 relay 的外部行为，包括输入、resize、ping/pong、退出和断开清理。测试使用文件与进程状态观察清理结果，不导入 relay 的内部帧解析工具。

配置远程设备后，会用同一条流程额外验证 SSH agent 上的 PTY：

```sh
URSI_E2E_REMOTE_DEVICE=localhost \
URSI_E2E_REMOTE_SSH_ARGS='["localhost","-o","BatchMode=yes"]' \
npm run test:e2e:device
```

`URSI_E2E_REMOTE_SSH_ARGS` 是完整的 SSH 参数数组，必须包含目标主机名。未配置远程设备时，远程用例显示为跳过，本机用例仍会执行。
