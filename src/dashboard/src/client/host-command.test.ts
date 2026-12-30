import { expect, test } from "bun:test";
import { hostEnrollmentCommand } from "./host-command";

test("explicit preparation pins runner and image and protects existing enrollment", () => {
  const details = {
    name: "test host",
    token: "sample",
    config: { controlPlaneUrl: "https://example.test" },
  };
  const standard = hostEnrollmentCommand(details, false);
  expect(standard).not.toContain("init --build");
  expect(standard).not.toContain("--version");
  const setup = hostEnrollmentCommand(details, false, "1.2.3");
  expect(setup).toContain("sudo test ! -e /etc/paws-runner");
  expect(setup).toContain("--runner --no-docker-access --version=1.2.3");
  expect(setup).toContain("PAWS_RUNNER_VERSION=1.2.3");
  expect(setup.indexOf("PAWS_RUNNER_VERSION")).toBeLessThan(setup.indexOf("runner enroll"));
  expect(setup).toContain("runner vm-host init --build");
  expect(setup).toEndWith("runner vm-host status");
  expect(() => hostEnrollmentCommand(details, false, "invalid")).toThrow();
});
