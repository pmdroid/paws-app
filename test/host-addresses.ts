import { useHostAddresses } from "../src/core/host-address";
import { GITHUB_ADDRESSES } from "../packages/plugin-github/src/host/github-addresses";

/* Why: Paws learns these from its code host when it starts. Tests of single modules start no Paws. */
useHostAddresses(GITHUB_ADDRESSES);
