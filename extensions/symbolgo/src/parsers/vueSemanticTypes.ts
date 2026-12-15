/**
 * 仅供定义查询使用的 Vue 响应式类型关系。
 *
 * 不加载/执行用户安装的 Vue，也不提供诊断；保留 reactive 的源对象成员和 ref 的 value 关系，
 * 让 TypeScript 能追溯 composable 返回的属性。合成声明不会作为跳转目标返回。
 * 这里只覆盖明确的响应式包装语义，其他 Vue API 仍由 Vue 语言服务解析。
 */
export const VUE_SEMANTIC_TYPES = `
declare const RefMarker: unique symbol;
export interface Ref<T> { value: T; [RefMarker]: true }
type Unwrap<T> = T extends Ref<infer V> ? Unwrap<V>
  : T extends (...args: any[]) => any ? T
  : T extends object ? { [K in keyof T]: Unwrap<T[K]> } : T;
export declare function reactive<T extends object>(value: T): Unwrap<T>;
export declare function shallowReactive<T extends object>(value: T): T;
export declare function readonly<T extends object>(value: T): { readonly [K in keyof T]: Unwrap<T[K]> };
export declare function shallowReadonly<T extends object>(value: T): { readonly [K in keyof T]: T[K] };
export declare function ref<T = any>(value?: T): Ref<Unwrap<T>>;
export declare function shallowRef<T = any>(value?: T): Ref<T>;
export declare function computed<T>(getter: () => T): Ref<T>;
export declare function computed<T>(options: { get(): T; set(value: T): void }): Ref<T>;
export declare function unref<T>(value: T): T extends Ref<infer V> ? V : T;
export declare function toRaw<T>(value: T): T;
export declare function toRefs<T extends object>(value: T): { [K in keyof T]: Ref<T[K]> };
`;
