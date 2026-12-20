import { Plugin } from "@opencode/plugin"

// The Desktop GUI half publishes the Go windows itself (Models.SetGoUsage);
// this part exists so the package registers as a server plugin (Desktop then
// loads the GUI part, the TUI its own part from the same entry).
export default Plugin.define({
  id: "opencode-go-meter",
  setup() {},
})
