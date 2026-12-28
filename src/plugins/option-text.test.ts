import { expect, test } from "bun:test";
import { optionTextProblem, type OptionText } from "./option-text";

const text: OptionText = {
  label: "North API key",
  description: "North bills what the work uses.",
  link: { label: "Get a key", url: "https://north.example/keys" },
};
const url = (address: string) => ({ ...text, link: { ...text.link, url: address } }) as OptionText;

test("a complete text with an https link passes", () => {
  expect(optionTextProblem(text)).toBeNull();
});

test.each([
  ["http", url("http://north.example/keys")],
  ["a script", url("javascript:alert(1)")],
  ["a user name", url("https://paws@north.example/keys")],
  ["a password", url("https://:secret@north.example/keys")],
  ["no address", url("keys")],
])("a link with %s is refused", (_, option) => {
  expect(optionTextProblem(option)).toContain("https://");
});

test.each([
  ["no label", { ...text, label: " " }],
  ["a long label", { ...text, label: "x".repeat(81) }],
  ["no description", { ...text, description: "" }],
  ["a long description", { ...text, description: "x".repeat(401) }],
  ["no name for the link", { ...text, link: { ...text.link, label: "" } }],
  ["no link", { label: text.label, description: text.description }],
  ["nothing at all", undefined],
])("a text with %s is refused", (_, option) => {
  expect(optionTextProblem(option as OptionText)).toBeString();
});
