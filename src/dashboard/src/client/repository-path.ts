export const checksPath = (id: string) =>
  `/api/repositories/${id.split("/").map(encodeURIComponent).join("/")}/checks`;
