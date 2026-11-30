# multisig.software vaults (draft)

Status: contract and fork tests only. roles.wei does not detect vaults yet, and `VaultModules` is not audited or deployed.

## Why an adapter

A Roles modifier executes through its target with `execTransactionFromModule(to, value, data, operation)`, the Safe module interface. A [multisig.software](https://www.multisig.software/docs.html) vault (`src/Multisig.sol` in src-company/multisig) has no modules. It has one `executor` slot (`setExecutor`, event `ChangedExecutor`), and it runs `execute(target, value, data, "")` from that address at once: no signatures and no timelock.

[`contract/VaultModules.sol`](../contract/VaultModules.sol) sits in that slot and gives the vault Safe's module interface:

| Safe | VaultModules |
| --- | --- |
| `enableModule`, `disableModule(prev, module)`, `isModuleEnabled`, `getModulesPaginated` | Same signatures and events; only the vault may call the first two |
| `execTransactionFromModule` / `…ReturnData` | Operation 0 → `vault.execute(to, value, data, "")`; operation 1 → `vault.execute(vault, 0, delegateCall(to, data), "")` |

A Roles modifier is set up with avatar = the vault and target = the adapter. One adapter per vault, `vault` fixed in the constructor, no owner and no upgrade path. Deploy it with the canonical CREATE2 deployer (salt + creation code + `abi.encode(vault)`), so its address is known before the vault's owners sign.

## Setting it up

New vault, in one transaction:
1. Predict the vault address (`MultisigFactory.create` with the chosen salt, as an `eth_call`; the address depends only on the salt).
2. Deploy the adapter for that address, and the Roles modifier with avatar = vault, target = adapter.
3. `createWithCalls(owners, delay, threshold, adapter, salt, [adapter], [0], [enableModule(roles)])`.

Existing vault, one owner proposal: `batch([adapter, vault], [0, 0], [enableModule(roles), setExecutor(adapter)])` targeting the vault itself. On a timelocked vault it waits out the delay like any other proposal.

## What differs from a Safe

- **Role members skip the timelock.** Executor calls are not delayed, as module calls on a Safe skip the threshold.
- **Every execution uses up a vault nonce.** `execute()` increments the nonce on every path, so signatures and approvals owners are collecting for the current nonce stop working when a member executes.
- **One executor.** Installing the adapter replaces the vault's executor, normally the TimelockExecutor, so the fast cancel path is gone: a cancel then waits out the delay like everything else. multisig.software's app refuses to clear the executor while a delay is set; whether it accepts replacing it with the adapter is untested.
- **No return data.** `execute()` returns nothing, so `execTransactionFromModuleReturnData` returns empty bytes on success. On failure it returns the revert data and `false`, as a Safe does.
- **Address rule.** A vault calls an executor whose address starts or ends with `0x1111` as a guard around every transaction; the constructor refuses such an address.

## Tests

`forge build`, then `node --test test/fork/vault-modules.test.mjs`. On a mainnet fork with the real `MultisigFactory`: installed at creation on a 1-day-timelock vault (member call executes at once and uses a nonce, delegatecall into MultiSendCallOnly, a failing call returns `false` to Roles), and installed on an existing vault by one owner proposal (strangers cannot enable or execute, a disabled module cannot execute).

## Still to do

- roles.wei: recognise a vault (45-byte clone or EIP-7702 delegation to the implementation), read its executor instead of the module list, check the adapter's `vault()` and code, and a setup plan.
- Hand-off: multisig.software links open a vault or an existing proposal, not a new one. Propose a prefill link to multisig.software; until then show target, value and calldata for its CUSTOM mode.
- Decide whether the adapter should provide a cancel path of its own.
- Audit, then an owner-run deployment.
