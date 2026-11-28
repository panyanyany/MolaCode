// 创建一个失败隔离的串行队列：前一项失败不会阻塞后续请求，但结果仍逐项返回调用方。
export function createSteerRequestQueue() {
  let tail = Promise.resolve();

  return {
    // 将一次 steer 操作按入队顺序执行，并让单项失败不影响后续操作。
    enqueue(operation) {
      const result = tail.then(operation, operation);
      tail = result.catch(() => undefined);
      return result;
    },
  };
}
