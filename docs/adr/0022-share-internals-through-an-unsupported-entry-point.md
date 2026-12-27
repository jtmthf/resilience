# Share internals between packages through an unsupported entry point

The packages are published separately but need each other's internals, such as the reactions that let the kernel run built-in policies cheaply. Each package that shares any exports them from `/internal`, which carries no promise to users. A user's policy goes through `definePolicy`, because a reaction relies on rules the kernel cannot check. Publishing an internal later is easy, while withdrawing a public export is not.

Packages accept a range of each other's versions, so an older package can run with newer internals. An incompatible change to `/internal` is therefore a breaking release of the package that owns it, even though no user is affected.

## Considered options

- **Public exports** would let custom policies run as cheaply as ours, but nobody has asked for that and we would have to support the contract.
- **Exact versions between our packages** would let internals change freely, but every package would have to be released and upgraded together.
