# Give the objects of each call shared getters

Handles, contexts and similar objects expose values that are created or read only on demand, so they need getters. The getters of an object literal are new functions each time. V8 then keeps the object in its slow dictionary form and, in our measurements on Node.js 26, frees it and everything its getters captured only in a full collection. Creating such objects in a loop took old space to between 82 and 90 MB, against 4 MB for a class. A busy process would hold every finished operation until then.

An object that is created for each call or operation therefore takes its getters from a class. Methods that callers may destructure are fields.

A class getter isn't copied by spreading. That is acceptable for handles and pipelines, but not for the contexts that sync gives to work: `fetch(url, { ...context })` would lose its signal and could no longer be cancelled, without any error. Those contexts define each member on the object itself, with a getter that all of them share. That keeps the fast form but costs about 65 ns for each member, so nothing else does it. The work of a policy is a hot path, so its context and that of a custom step use a class, and the README warns about spreading.

Tests check that these objects have fast properties. The state behind a public object is held in a symbol rather than a private field, because a private field can't be read through a `Proxy`. The contexts of execution and of the ordered policy list are the exception, as [ADR 0020](0020-create-an-operation-when-something-needs-it.md) explains.
