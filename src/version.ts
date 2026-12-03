import { productName, version } from '../package.json';

// 整版标签省略末尾的 .0，补丁版保留完整版本号。
export const RELEASE_TAG = `v${version.replace(/^(\d+\.\d+)\.0$/u, '$1')}`;
export const VERSION_LABEL = `${productName} ${RELEASE_TAG}`;
