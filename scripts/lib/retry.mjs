import { setTimeout as sleep } from 'node:timers/promises';

/** 网络操作的统一重试：间隔逐次加长，最后一次的错误原样抛出。 */
export const retry = async (label, action, { attempts = 3, delay = 2000 } = {}) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(`${label}失败（第 ${attempt}/${attempts} 次），稍后重试：${error.message}`);
      await sleep(delay * attempt);
    }
  }
};
