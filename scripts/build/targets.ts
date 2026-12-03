export { RELEASE_TAG } from '../../src/version';

export const EXECUTABLE_NAMES = {
  win32: 'PocketHost.exe',
  linux: 'PocketHost',
} as const;

export const BUILD_TARGETS = [
  { platform: 'windows-x64', executable: EXECUTABLE_NAMES.win32 },
  { platform: 'linux-x64', executable: EXECUTABLE_NAMES.linux },
] as const;

export type BuildPlatform = typeof BUILD_TARGETS[number]['platform'];
