// 浏览器和服务端共用总条数上限，避免导入成功后再次保存时被截断。
export const QUICK_MESSAGE_LIMIT = 255;

// 保存请求携带此版本，区分仍会按旧上限截断快照的页面。
export const QUICK_MESSAGE_SAVE_VERSION = 1;
