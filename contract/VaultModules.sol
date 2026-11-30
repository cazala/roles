// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev The part of a multisig.software vault (src-company/multisig, Multisig.sol) this adapter uses.
interface IVault {
    function execute(address target, uint256 value, bytes calldata data, bytes calldata sigs) external payable;
    function delegateCall(address target, bytes calldata data) external payable;
}

/// @title VaultModules
/// @notice Lets Zodiac modules (a Roles modifier) act for a multisig.software vault.
/// @dev A vault has one executor slot and no module list. Installed as that executor, this contract
///      gives the vault Safe's module interface: the vault enables and disables modules here, and an
///      enabled module calls `execTransactionFromModule` exactly as it would on a Safe. Each call
///      becomes `vault.execute(to, value, data, "")`, which a vault runs at once for its executor,
///      without signatures and without its timelock.
///
///      Set up a Roles modifier with avatar = the vault and target = this contract.
///
///      One deployment per vault, `vault` fixed at construction, no owner and no upgrade path: the
///      vault itself is the only account that can change anything. Deploy it with CREATE2 so its
///      address can be known, and checked, before the vault's owners sign anything.
///
///      Differences from a Safe that a module and its users should know:
///      - Every execution uses up one vault nonce (execute() increments it on every path), so
///        signatures owners are collecting for the current nonce stop working.
///      - The vault returns no data from execute(), so the ReturnData variant returns empty bytes
///        on success; on failure it returns the revert data, as a Safe does.
///      - DelegateCall runs through the vault's own delegateCall(); `value` is ignored, as on a Safe.
///      - Installing this as executor replaces whatever executor the vault had (normally the
///        TimelockExecutor, which provides the fast cancel path).
contract VaultModules {
    event EnabledModule(address indexed module);
    event DisabledModule(address indexed module);
    event ExecutionFromModuleSuccess(address indexed module);
    event ExecutionFromModuleFailure(address indexed module);

    error Unauthorized();
    error InvalidModule(address module);
    error InvalidPageSize();
    error VaultMarker();

    address internal constant SENTINEL = address(1);

    /// @notice The vault this contract executes for, and the only account that may configure it.
    address public immutable vault;

    /// @dev Enabled modules as a linked list from SENTINEL back to SENTINEL, as in Safe's ModuleManager.
    mapping(address => address) internal modules;

    constructor(address vault_) {
        // A vault calls an executor whose address starts or ends with 0x1111 as a guard before and after
        // every execution. This contract is not a guard; at such an address every vault transaction
        // would call back into it and revert.
        if (uint160(address(this)) >> 144 == 0x1111 || uint160(address(this)) & 0xFFFF == 0x1111) revert VaultMarker();
        vault = vault_;
        modules[SENTINEL] = SENTINEL;
    }

    modifier onlyVault() {
        if (msg.sender != vault) revert Unauthorized();
        _;
    }

    // ---- Module management (the vault calls these through its own proposals) ----

    function enableModule(address module) external onlyVault {
        if (module == address(0) || module == SENTINEL) revert InvalidModule(module);
        if (modules[module] != address(0)) revert InvalidModule(module);
        modules[module] = modules[SENTINEL];
        modules[SENTINEL] = module;
        emit EnabledModule(module);
    }

    function disableModule(address prevModule, address module) external onlyVault {
        if (module == address(0) || module == SENTINEL) revert InvalidModule(module);
        if (modules[prevModule] != module) revert InvalidModule(module);
        modules[prevModule] = modules[module];
        modules[module] = address(0);
        emit DisabledModule(module);
    }

    function isModuleEnabled(address module) public view returns (bool) {
        return module != SENTINEL && modules[module] != address(0);
    }

    /// @notice Same shape as Safe's: `next` is SENTINEL when the list is exhausted.
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory array, address next)
    {
        if (start != SENTINEL && !isModuleEnabled(start)) revert InvalidModule(start);
        if (pageSize == 0) revert InvalidPageSize();
        array = new address[](pageSize);
        uint256 count;
        next = modules[start];
        while (next != address(0) && next != SENTINEL && count < pageSize) {
            array[count++] = next;
            next = modules[next];
        }
        if (next != SENTINEL && count != 0) next = array[count - 1];
        assembly ("memory-safe") {
            mstore(array, count)
        }
    }

    // ---- Execution (enabled modules call these, as on a Safe) ----

    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success)
    {
        (success,) = _exec(to, value, data, operation);
    }

    function execTransactionFromModuleReturnData(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success, bytes memory returnData)
    {
        return _exec(to, value, data, operation);
    }

    function _exec(address to, uint256 value, bytes calldata data, uint8 operation)
        internal
        returns (bool success, bytes memory returnData)
    {
        if (!isModuleEnabled(msg.sender)) revert Unauthorized();
        if (operation > 1) revert Unauthorized();
        bytes memory call = operation == 0
            ? abi.encodeCall(IVault.execute, (to, value, data, ""))
            : abi.encodeCall(IVault.execute, (vault, 0, abi.encodeCall(IVault.delegateCall, (to, data)), ""));
        (success, returnData) = vault.call(call);
        if (success) {
            returnData = "";
            emit ExecutionFromModuleSuccess(msg.sender);
        } else {
            emit ExecutionFromModuleFailure(msg.sender);
        }
    }
}
