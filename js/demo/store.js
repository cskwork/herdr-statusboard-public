/** 데모의 상태를 한곳에 둔다. 탭마다 같은 상태를 구독하므로 한 화면의 동작이 다른 화면에도 보인다. */
export function createStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
      for (const listener of listeners) listener(state);
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
    },
  };
}
