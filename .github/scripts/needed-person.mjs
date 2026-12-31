/**
 * The login to assign when a person is needed: the account itself if it is a listed person,
 * otherwise the only listed person, otherwise none.
 */
export function chooseNeededPerson(account, { humans, logins }) {
  if (account && humans.has(account.id)) return account.login;
  if (humans.size !== 1) return "";
  const [onlyId] = humans;
  return [...logins].find(([, id]) => id === onlyId)?.[0] ?? "";
}
