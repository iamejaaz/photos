export const startFiles = {
  output: {
    strictExecutionOrder: true,
    codeSplitting: {
      groups: [{ name: 'start', test: /src\/(app\.ts|pages\/(PhotosLayout|Timeline)\.vue|vault\/VaultDialog\.vue)/ }],
    },
  },
}
