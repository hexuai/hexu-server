import {
  __hostInput,
  __markChanged,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "./runtime.js";

// --- Minimal @tanstack/react-query shim ---
const __queries = {};
/** How long a query follows the app's own lists after a change that the daemon has yet to confirm. */
const __QUERY_FOLLOW_MS = 15000;
function __listVersions() {
  const v = __hostInput.versions || {};
  return v.agents + "/" + v.workspaces + "/" + v.projects;
}
function __query(queryKey) {
  const id = JSON.stringify(queryKey === undefined ? [] : queryKey);
  if (!__queries[id]) {
    __queries[id] = {
      key: queryKey, fn: null, data: undefined, error: null, at: 0,
      running: null, observers: 0, lists: "", followUntil: 0,
    };
  }
  return __queries[id];
}
function __fetchQuery(query) {
  if (query.running) return query.running;
  query.lists = __listVersions();
  const settle = (data, error) => {
    query.running = null;
    query.at = Date.now();
    query.error = error;
    if (!error) query.data = data;
    __markChanged();
    return { data: query.data, error, isError: !!error, isSuccess: !error, status: error ? "error" : "success" };
  };
  __markChanged();
  query.running = Promise.resolve()
    .then(() => query.fn({ queryKey: query.key }))
    .then((data) => settle(data, null), (error) => settle(undefined, error || new Error("The query failed")));
  return query.running;
}
export function useQuery(opts) {
  const query = __query(opts && opts.queryKey);
  if (opts && typeof opts.queryFn === "function") query.fn = opts.queryFn;
  const enabled = !!query.fn && !(opts && opts.enabled === false);
  const staleTime = opts && typeof opts.staleTime === "number" ? opts.staleTime : 0;
  const every = enabled && typeof opts.refetchInterval === "number" ? opts.refetchInterval : 0;
  const lists = __listVersions();
  useEffect(() => {
    query.observers += 1;
    return () => { query.observers -= 1; };
  }, [query]);
  useEffect(() => {
    if (enabled && (!query.at || Date.now() - query.at >= staleTime)) __fetchQuery(query);
  }, [query, enabled]);
  useEffect(() => {
    if (every <= 0) return undefined;
    const timer = setInterval(() => __fetchQuery(query), every);
    return () => clearInterval(timer);
  }, [query, every]);
  useEffect(() => {
    // Also once a fetch that began with older lists is back.
    if (enabled && query.at && lists !== query.lists && Date.now() < query.followUntil) __fetchQuery(query);
  }, [query, enabled, lists, query.at]);
  const isError = !!query.error;
  const isPending = query.data === undefined && !isError;
  return {
    data: query.data,
    error: query.error,
    status: isError ? "error" : isPending ? "pending" : "success",
    isPending,
    isError,
    isSuccess: !isError && !isPending,
    isFetching: !!query.running,
    isLoading: isPending && !!query.running,
    dataUpdatedAt: query.at,
    refetch: (options) => __fetchQuery(query).then((result) => {
      if (options && options.throwOnError && result.error) throw result.error;
      return result;
    }),
  };
}
export function useMutation(opts) {
  const [state, setState] = useState({ status: "idle", data: undefined, error: null, variables: undefined });
  const latest = useRef(null);
  latest.current = opts || {};
  const last = useRef(0);
  const mutateAsync = useCallback((variables, extra) => {
    const id = last.current + 1;
    last.current = id;
    const show = (status, data, error) => {
      if (last.current === id) setState({ status, data, error, variables });
    };
    const tell = (name, first, second, third) => {
      if (typeof latest.current[name] === "function") latest.current[name](first, second, third);
      if (extra && typeof extra[name] === "function") extra[name](first, second, third);
    };
    show("pending", undefined, null);
    return Promise.resolve().then(() => latest.current.mutationFn(variables)).then(
      (data) => {
        show("success", data, null);
        tell("onSuccess", data, variables);
        tell("onSettled", data, null, variables);
        return data;
      },
      (error) => {
        show("error", undefined, error || new Error("The change failed"));
        tell("onError", error, variables);
        tell("onSettled", undefined, error, variables);
        throw error;
      },
    );
  }, []);
  return {
    mutate: (variables, extra) => { mutateAsync(variables, extra).catch(() => {}); },
    mutateAsync,
    status: state.status,
    isIdle: state.status === "idle",
    isPending: state.status === "pending",
    isError: state.status === "error",
    isSuccess: state.status === "success",
    data: state.data,
    error: state.error,
    variables: state.variables,
    reset() {
      last.current += 1;
      setState({ status: "idle", data: undefined, error: null, variables: undefined });
    },
  };
}
const __queryClient = {
  invalidateQueries(filter) {
    const prefix = filter && filter.queryKey ? JSON.stringify(filter.queryKey).slice(0, -1) : "[";
    const ids = Object.keys(__queries);
    const waits = [];
    for (let i = 0; i < ids.length; i++) {
      const query = __queries[ids[i]];
      const next = ids[i][prefix.length];
      if (ids[i].slice(0, prefix.length) !== prefix || (prefix !== "[" && next !== "," && next !== "]")) continue;
      query.followUntil = Date.now() + __QUERY_FOLLOW_MS;
      if (query.observers > 0 && query.fn) waits.push(__fetchQuery(query));
      else query.at = 0;
    }
    return Promise.all(waits).then(() => undefined);
  },
  setQueryData(queryKey, next) {
    const query = __query(queryKey);
    query.data = typeof next === "function" ? next(query.data) : next;
    query.at = Date.now();
    query.error = null;
    __markChanged();
    return query.data;
  },
  getQueryData(queryKey) { return __query(queryKey).data; },
};
export function useQueryClient() { return __queryClient; }
