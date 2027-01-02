import assert from "node:assert/strict";
import test from "node:test";
import { hasFormSubmissionConfirmation, isFormSubmissionBrowserCall } from "./form-submission-evidence.js";

test("recognizes an explicit Google Forms submit click", () => {
  assert.equal(isFormSubmissionBrowserCall("browser.click", { textTarget: "ส่ง" }), true);
  assert.equal(isFormSubmissionBrowserCall("browser.click", { selector: "button[type=submit]" }), true);
  assert.equal(isFormSubmissionBrowserCall("browser.click", { selector: "button[type=\"submit\"]" }), true);
  assert.equal(isFormSubmissionBrowserCall("browser.click", { textTarget: "Next" }), false);
});

test("requires an explicit submission receipt before reconciling a timed-out submit", () => {
  assert.equal(hasFormSubmissionConfirmation({ content: "Your response has been recorded" }), true);
  assert.equal(hasFormSubmissionConfirmation({ content: "คำตอบของคุณได้รับการบันทึกแล้ว" }), true);
  assert.equal(hasFormSubmissionConfirmation({ content: "Please fill out this required question" }), false);
  assert.equal(hasFormSubmissionConfirmation({ content: "Submit" }), false);
  assert.equal(hasFormSubmissionConfirmation(undefined), false);
});
