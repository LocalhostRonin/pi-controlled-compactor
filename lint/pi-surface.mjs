// The two lists the lint config and tests/pi-surface.contract.ts share: the contract test derives both from pi's installed types and fails when they drift.

// Where pi's declarations live: a member counts as pi's when a declaration of it sits under this path.
export const PI_PACKAGE_DECLARED_UNDER = '/node_modules/@earendil-works/pi-coding-agent/'

// ExtensionAPI members that hand pi's raw context to a callback, and the file that declares them.
export const PI_REGISTRARS = ['on', 'registerTool', 'registerCommand', 'registerShortcut', 'registerVirtualModel']
export const PI_REGISTRARS_DECLARED_UNDER = `${PI_PACKAGE_DECLARED_UNDER}dist/core/extensions/types.d.ts`

// Outside the adapter, the only pi names a file may import: none of them carries or hands out pi's raw context.
export const PI_ALLOWED_IMPORTS = {
  '@earendil-works/pi-coding-agent': ['compact', 'convertToLlm', 'serializeConversation', 'CompactionResult', 'SessionBeforeCompactEvent', 'ModelRegistry'],
  '@earendil-works/pi-ai': ['uuidv7', 'ThinkingLevel', 'Model', 'Api'],
}
