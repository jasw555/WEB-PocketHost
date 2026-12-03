/** 模块之间共用的 unknown 值守卫，不依赖服务或构建代码。 */
/** Reflect 访问前的最小守卫；函数也可携带属性，因此一并允许。 */
export function isObjectLike(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/** 适用于 JSON 配置的对象守卫：排除 null、数组和函数，不检查对象的原型。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 接受 Promise 及带 then 方法的对象，兼容注册器返回的异步清理句柄。 */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isObjectLike(value) && 'then' in value && typeof value.then === 'function';
}

/** catch 的值不一定是 Error；统一转换，避免异常处理本身访问不存在的 message。 */
export function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
