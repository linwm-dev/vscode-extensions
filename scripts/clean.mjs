// 删除可重新生成的构建和测试编译结果。VSIX 和已下载的 VS Code 不在清理范围内。
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { extensionRoot, listExtensions } from './lib/workspace.mjs';

for (const name of await listExtensions()) {
  for (const directory of ['dist', 'out']) {
    await rm(join(extensionRoot(name), directory), { recursive: true, force: true });
  }
}
