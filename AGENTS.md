# T3Host 自动化测试

- 测试与验收（包括临时脚本）默认使用回放或模拟服务。禁止启动日常 T3 配置、真实模型 CLI 或用真实登录做后台探测。
- 需要启动 T3 桌面或后端时，先用 `tests/helpers/t3-test-profile.ts` 的 `prepareDesktopTest()` 创建独立配置，向子进程传入返回的 `env`，桌面启动还须传入 `args`。只传本地回放脚本时使用 `prepareDesktopTest(replayScript)`。不要合并日常环境变量，禁止复用日常用户目录。
- 需要验证特定驱动时，从 `disabledTestProviders(root)` 开始，仅对所需驱动使用测试夹具的绝对路径。必须在启动前显式禁用其余内置提供方，包括 `codex` 和 `claudeAgent`。缺少配置、模拟程序或隔离条件时停止测试，不回退到真实程序。
- 确认测试进程退出后清理自己的临时目录。真实账号联调须由用户明确指定，不属于默认自动化测试。
