// 信号转发集成测试夹具：spawn 一个长驻子进程（命令行带 marker 供 pgrep 定位），
// 自身挂住等待信号；配合 dev-process.test.ts 验证 SIGINT 转发（整组终止 + 退出码 130）。
// 信号转发由 spawnCommand 自动安装，无需显式调用。
import { spawnCommand } from '../../dev-process';

const marker = process.argv[2] ?? 'signal-fixture-default';
// tsx cli 是 wrapper 进程，真实脚本进程是它的子进程；
// 上报脚本进程自身 pid，测试要把 SIGINT 发给这里而不是 wrapper。
console.log(process.pid);
spawnCommand(`node -e "/* ${marker} */ setInterval(() => {}, 1000)"`);

// 夹具自身不能退出，挂住等测试发 SIGINT
setInterval(() => {}, 1000);
