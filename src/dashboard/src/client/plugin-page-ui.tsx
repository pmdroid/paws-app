import type { PageFixture } from "../../../../test/plugin-page-fixture";
import { openPage } from "./page-ui";
import { PluginDataPage } from "./plugin-data-page";

const PATH = "/pages/incidents";

export async function openPluginPage(
  { send }: PageFixture,
  person: "admin" | "member",
  search = "",
) {
  const at = await openPage({
    ...{ send, person, address: PATH + search },
    page: ({ pathname, search: current }, show) =>
      pathname === PATH && <PluginDataPage plugin="incidents" search={current} show={show} />,
  });
  return { ...at, address: () => at.address().slice(PATH.length) };
}
