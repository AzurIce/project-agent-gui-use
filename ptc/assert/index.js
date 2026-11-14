export function assert(condition, message = "Assertion failed") {
    if (!condition) throw new Error(message);
}

function equivalent(a, b, seen = new WeakMap()) {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (!Array.isArray(a) && (![Object.prototype, null].includes(Object.getPrototypeOf(a)) || ![Object.prototype, null].includes(Object.getPrototypeOf(b)))) {
        throw new Error("equal supports plain objects, arrays and primitive values");
    }
    if (seen.has(a)) return seen.get(a) === b;
    seen.set(a, b);
    const ak = Object.keys(a).sort(), bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((k, i) => k === bk[i] && equivalent(a[k], b[k], seen)) && (!Array.isArray(a) || a.length === b.length);
}

export function equal(actual, expected, message = "Values differ") {
    if (!equivalent(actual, expected)) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

export function throws(fn, contains = "") {
    try { fn(); } catch (error) {
        assert(String(error.message).includes(contains), `Unexpected error: ${error.message}`);
        return error;
    }
    throw new Error("Expected function to throw");
}

export async function rejects(fn, contains = "") {
    try { await fn(); } catch (error) {
        assert(String(error.message).includes(contains), `Unexpected error: ${error.message}`);
        return error;
    }
    throw new Error("Expected promise to reject");
}
