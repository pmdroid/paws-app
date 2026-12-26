/* Why: One source for both copies while Paws still ships Hetzner. The code moves here when the bundled copy goes. */
export { createHetznerPackage as default } from "../../../src/plugins/builtins/hetzner/package";
// Why: The provider tests run this against a fake Hetzner.
export { createHetznerVmPlugin } from "../../../src/plugins/builtins/hetzner";
