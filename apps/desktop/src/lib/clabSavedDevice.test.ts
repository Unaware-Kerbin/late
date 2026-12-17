import assert from "node:assert/strict";
import { test } from "node:test";
import { coerceDevice, type AuthProfile } from "../types";
import { findSavedContainerlabDevice } from "./clabSavedDevice";

const device = coerceDevice({
  id: "saved-node",
  name: "leaf-1",
  kind: "ssh",
  folder: "Containerlab",
  host: "192.0.2.10",
  jump_host: "operator@lab",
  auth_profile_id: "node-login",
});
const profile: AuthProfile = {
  id: "node-login",
  name: "leaf-1 login",
  username: "admin",
  has_password: false,
  use_agent: true,
};
const target = {
  host: "192.0.2.10",
  jumpHost: "operator@lab",
  name: "leaf-1",
  username: "admin",
  password: "",
};

test("Containerlab reuses the saved device for the same route and login", () => {
  assert.equal(findSavedContainerlabDevice([device], [profile], target), device);
  assert.equal(
    findSavedContainerlabDevice([device], [profile], { ...target, jumpHost: "operator@other-lab" }),
    undefined,
  );
  assert.equal(
    findSavedContainerlabDevice([device], [profile], { ...target, username: "guest" }),
    undefined,
  );
});

test("Containerlab avoids inheriting credentials or modifying a shared profile", () => {
  const passwordProfile = { ...profile, has_password: true, use_agent: false };
  assert.equal(findSavedContainerlabDevice([device], [passwordProfile], target), undefined);
  assert.equal(
    findSavedContainerlabDevice([device], [passwordProfile], { ...target, password: "replacement" }),
    device,
  );
  assert.equal(
    findSavedContainerlabDevice([device], [{ ...profile, key_path: "/keys/custom" }], target),
    undefined,
  );
  assert.equal(
    findSavedContainerlabDevice([device, { ...device, id: "other-device" }], [profile], target),
    undefined,
  );
});
