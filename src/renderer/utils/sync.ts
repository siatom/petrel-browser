import { getCurrentInstance } from 'vue';

type FlushableInstance = { update(): void; isUnmounted?: boolean };

export function useSyncUpdate(): () => void {
  const instance = getCurrentInstance() as unknown as FlushableInstance | null;
  return () => {
    if (instance && !instance.isUnmounted) instance.update();
  };
}
