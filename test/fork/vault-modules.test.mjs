// VaultModules (contract/VaultModules.sol) against real multisig.software vaults on the fork: a Roles
// modifier with avatar = vault and target = the adapter, installed both at vault creation and on an
// existing vault. Needs `forge build` first (the bytecode comes from out/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startFork, tx, ACCOUNTS } from './anvil.mjs';
import { calldata, read, roleKey, MASTER, FACTORY, MULTISEND } from '../../src/roles.js';
import { encodeParameters } from '../../src/abicoder.js';
import { strip, word, keccakText } from '../../src/abi.js';

const VAULT_FACTORY = '0x000000000e8cb9ed9dc2114d79d9215eacb9cb07';
const CREATE2 = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const BYTECODE = JSON.parse(readFileSync(new URL('../../out/VaultModules.sol/VaultModules.json', import.meta.url))).bytecode.object;
const OWNER = ACCOUNTS[0], MEMBER = ACCOUNTS[1], OTHER = ACCOUNTS[3];
const KEY = roleKey('treasurer');
const SENTINEL = '0x0000000000000000000000000000000000000001';
const DEAD = '0x000000000000000000000000000000000000dead', BEEF = '0x000000000000000000000000000000000000beef';

const CREATE = 'create(address[] owners,uint32 delay,uint256 threshold,address executor,uint256 salt)';
const CREATE_WITH_CALLS = 'createWithCalls(address[] owners,uint32 delay,uint256 threshold,address executor,uint256 salt,address[] targets,uint256[] values,bytes[] datas)';
const EXEC_ROLE = 'execTransactionWithRole(address to,uint256 value,bytes data,uint8 operation,bytes32 roleKey,bool shouldRevert)';

const balance = async (f, a) => BigInt(await f.rpc('eth_getBalance', [a, 'latest']));
const call = (f, to, data, from = OWNER) => f.rpc('eth_call', [{ from, to, data }, 'latest']);
// The vault's sender bypass: v = 0 with the owner in r, satisfied because the owner submits.
const senderSig = (owner) => '0x' + word(owner) + word(0) + '00';

async function deployAdapter(f, vault) {
  const initcode = BYTECODE + encodeParameters([{ type: 'address' }], [vault]).slice(2);
  const data = '0x' + word(0) + strip(initcode);
  const address = '0x' + strip(await call(f, CREATE2, data)).slice(-40);
  await tx(f.rpc, OWNER, CREATE2, data);
  return address;
}
async function deployRoles(f, avatar, target, salt) {
  const init = calldata('setUp(bytes initParams)', [encodeParameters(Array(3).fill({ type: 'address' }), [OWNER, avatar, target])]);
  const args = [MASTER, init, salt];
  const sig = 'deployModule(address masterCopy,bytes initializer,uint256 saltNonce)';
  const [address] = await read(f.rpc, FACTORY, sig, ['address'], 'latest', args);
  await tx(f.rpc, OWNER, FACTORY, calldata(sig, args));
  return address;
}
async function configure(f, roles) {
  const send = (sig, args) => tx(f.rpc, OWNER, roles, calldata(sig, args));
  await send('assignRoles(address module,bytes32[] roleKeys,bool[] memberOf)', [MEMBER, [KEY], [true]]);
  await send('allowTarget(bytes32 roleKey,address targetAddress,uint8 options)', [KEY, DEAD, 1n]); // Send
  await send('allowTarget(bytes32 roleKey,address targetAddress,uint8 options)', [KEY, MULTISEND, 3n]); // Both
}
const roleExec = (f, roles, to, value, data = '0x', operation = 0n, shouldRevert = true) =>
  tx(f.rpc, MEMBER, roles, calldata(EXEC_ROLE, [to, value, data, operation, KEY, shouldRevert]));
const vaultNonce = async (f, vault) => (await read(f.rpc, vault, 'nonce()', ['uint32']))[0];

test('installed at creation: a role member spends from a timelocked vault at once, by call and by delegatecall', { timeout: 120000 }, async () => {
  const f = await startFork();
  try {
    const salt = 0x5a17n;
    const args = [[OWNER], 86400n, 1n, null, salt];
    const vault = '0x' + strip(await call(f, VAULT_FACTORY, calldata(CREATE, [[OWNER], 86400n, 1n, OTHER, salt]))).slice(-40);
    const adapter = await deployAdapter(f, vault);
    const roles = await deployRoles(f, vault, adapter, 7001n);
    args[3] = adapter;
    await tx(f.rpc, OWNER, VAULT_FACTORY, calldata(CREATE_WITH_CALLS, [...args, [adapter], [0n], [calldata('enableModule(address module)', [roles])]]));
    assert.equal((await read(f.rpc, vault, 'executor()', ['address']))[0], adapter);
    assert.equal((await read(f.rpc, adapter, 'vault()', ['address']))[0], vault);
    const [page, next] = await read(f.rpc, adapter, 'getModulesPaginated(address start,uint256 pageSize)', ['address[]', 'address'], 'latest', [SENTINEL, 10n]);
    assert.deepEqual(page, [roles]); assert.equal(next, SENTINEL);
    await configure(f, roles);
    await tx(f.rpc, OWNER, vault, '0x', 10n ** 18n);

    // Call: immediate despite the 1-day delay, and it uses up a vault nonce.
    const nonce = await vaultNonce(f, vault), before = await balance(f, DEAD);
    await roleExec(f, roles, DEAD, 1000n);
    assert.equal(await balance(f, DEAD) - before, 1000n);
    assert.equal(await vaultNonce(f, vault), nonce + 1n);

    // DelegateCall: MultiSendCallOnly run in the vault's context through its delegateCall().
    const leg = (to, value) => '00' + strip(to) + word(value) + word(0);
    const batch = calldata('multiSend(bytes transactions)', ['0x' + leg(DEAD, 5n) + leg(BEEF, 7n)]);
    const [d0, b0] = [await balance(f, DEAD), await balance(f, BEEF)];
    await roleExec(f, roles, MULTISEND, 0n, batch, 1n);
    assert.equal(await balance(f, DEAD) - d0, 5n);
    assert.equal(await balance(f, BEEF) - b0, 7n);

    // A failing call returns false to Roles (shouldRevert = false) instead of reverting the transaction.
    await tx(f.rpc, OWNER, roles, calldata('allowTarget(bytes32 roleKey,address targetAddress,uint8 options)', [KEY, adapter, 0n]));
    const failing = calldata('getModulesPaginated(address start,uint256 pageSize)', [DEAD, 1n]);
    const receipt = await roleExec(f, roles, adapter, 0n, failing, 0n, false);
    const failure = keccakText('ExecutionFromModuleFailure(address)');
    assert.ok(receipt.logs.some((l) => l.address === adapter && l.topics[0] === failure && l.topics[1] === '0x' + word(roles)));
    await assert.rejects(roleExec(f, roles, adapter, 0n, failing, 0n, true));
  } finally { f.stop(); }
});

test('installed on an existing vault; only the vault configures it and only its modules execute', { timeout: 120000 }, async () => {
  const f = await startFork();
  try {
    const salt = 0x5a18n;
    const vault = '0x' + strip(await call(f, VAULT_FACTORY, calldata(CREATE, [[OWNER], 0n, 1n, '0x' + '0'.repeat(40), salt]))).slice(-40);
    await tx(f.rpc, OWNER, VAULT_FACTORY, calldata(CREATE, [[OWNER], 0n, 1n, '0x' + '0'.repeat(40), salt]));
    const adapter = await deployAdapter(f, vault);
    const roles = await deployRoles(f, vault, adapter, 7002n);

    // Strangers cannot enable modules or execute.
    await assert.rejects(tx(f.rpc, OTHER, adapter, calldata('enableModule(address module)', [OTHER])));
    await assert.rejects(tx(f.rpc, OTHER, adapter, calldata('execTransactionFromModule(address to,uint256 value,bytes data,uint8 operation)', [DEAD, 0n, '0x', 0n])));

    // One owner proposal: batch(enableModule on the adapter, setExecutor on the vault).
    const inner = calldata('batch(address[] targets,uint256[] values,bytes[] datas)', [[adapter, vault], [0n, 0n], [calldata('enableModule(address module)', [roles]), calldata('setExecutor(address executor)', [adapter])]]);
    await tx(f.rpc, OWNER, vault, calldata('execute(address target,uint256 value,bytes data,bytes sigs)', [vault, 0n, inner, senderSig(OWNER)]));
    assert.equal((await read(f.rpc, vault, 'executor()', ['address']))[0], adapter);
    assert.equal((await read(f.rpc, adapter, 'isModuleEnabled(address module)', ['bool'], 'latest', [roles]))[0], true);

    await configure(f, roles);
    await tx(f.rpc, OWNER, vault, '0x', 10n ** 18n);
    const before = await balance(f, DEAD);
    await roleExec(f, roles, DEAD, 42n);
    assert.equal(await balance(f, DEAD) - before, 42n);

    // The vault disables the module; Roles can no longer execute.
    const disable = calldata('disableModule(address prevModule,address module)', [SENTINEL, roles]);
    await tx(f.rpc, OWNER, vault, calldata('execute(address target,uint256 value,bytes data,bytes sigs)', [adapter, 0n, disable, senderSig(OWNER)]));
    assert.equal((await read(f.rpc, adapter, 'isModuleEnabled(address module)', ['bool'], 'latest', [roles]))[0], false);
    await assert.rejects(roleExec(f, roles, DEAD, 1n));
  } finally { f.stop(); }
});
