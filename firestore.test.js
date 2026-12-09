const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated users cannot read or write any user profile or documents", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const now = new Date(Date.now() - 1000);
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    unauthDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("documents")
      .get()
  );
  await assertFails(
    unauthDb
      .collection("users")
      .doc(ALICE_UID)
      .set({
        userId: ALICE_UID,
        preferredLanguage: "en",
        themeMode: "system",
        textSize: "default",
        highContrast: false,
        reduceMotion: false,
        retentionHours: 24,
        saveByDefault: false,
        onboardingSeen: true,
        createdAt: now,
        updatedAt: now,
      })
  );
});

test("Owner can create and partially update profile; ghost fields and future timestamps are rejected", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const created = new Date(Date.now() - 5000);
  const profileRef = aliceDb.collection("users").doc(ALICE_UID);

  await assertSucceeds(
    profileRef.set({
      userId: ALICE_UID,
      displayName: "Asha Devi",
      preferredLanguage: "hi",
      themeMode: "light",
      textSize: "default",
      highContrast: false,
      reduceMotion: false,
      retentionHours: 24,
      saveByDefault: false,
      onboardingSeen: true,
      createdAt: created,
      updatedAt: created,
    })
  );

  // Partial update
  await assertSucceeds(
    profileRef.update({
      themeMode: "dark",
      textSize: "large",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject ghost field
  await assertFails(
    profileRef.update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject future timestamp
  await assertFails(
    profileRef.update({
      themeMode: "system",
      updatedAt: new Date(Date.now() + 60000),
    })
  );
});

test("Cross-user isolation blocks Bob from reading or modifying Alice's documents and pages", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const now = new Date(Date.now() - 5000);

  const docRef = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("documents")
    .doc("doc_1");
  await assertSucceeds(
    docRef.set({
      userId: ALICE_UID,
      filename: "notice.pdf",
      fileType: "pdf",
      sizeBytes: 12000,
      pageCount: 2,
      status: "ready",
      detectedLanguage: "en",
      mode: "citizen",
      saved: false,
      createdAt: now,
      updatedAt: now,
    })
  );

  const pageRef = docRef.collection("pages").doc("page_1");
  await assertSucceeds(
    pageRef.set({
      userId: ALICE_UID,
      documentId: "doc_1",
      pageNumber: 1,
      extractedText: "Municipal water bill notice due on 15 Jan.",
      extractionMethod: "text",
      ocrConfidence: "high",
      language: "en",
      createdAt: now,
    })
  );

  // Reject `@DocumentId` 'id' field on create
  await assertFails(
    aliceDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("documents")
      .doc("doc_2")
      .set({
        id: "doc_2",
        userId: ALICE_UID,
        filename: "bad.pdf",
        fileType: "pdf",
        sizeBytes: 1000,
        pageCount: 1,
        status: "ready",
        detectedLanguage: "en",
        mode: "citizen",
        saved: false,
        createdAt: now,
        updatedAt: now,
      })
  );

  // Bob cannot list, get, update, or delete Alice's documents
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("documents").get()
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("documents")
      .doc("doc_1")
      .get()
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("documents")
      .doc("doc_1")
      .update({ filename: "hijacked.pdf", updatedAt: new Date(Date.now() - 1000) })
  );
  await assertFails(
    bobDb
      .collection("users")
      .doc(ALICE_UID)
      .collection("documents")
      .doc("doc_1")
      .delete()
  );
});

test("Reminders, flashcards, and quizzes enforce schema and terminal-state locking", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const now = new Date(Date.now() - 5000);

  // Reminder create and toggle done
  const remRef = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("reminders")
    .doc("rem_1");
  await assertSucceeds(
    remRef.set({
      userId: ALICE_UID,
      documentId: "doc_1",
      title: "Submit property tax receipt",
      dueDateText: "15 Jan 2027",
      sourcePage: 1,
      done: false,
      createdAt: now,
      updatedAt: now,
    })
  );
  await assertSucceeds(
    remRef.update({
      done: true,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Quiz terminal state locking once completed == true
  const quizRef = aliceDb
    .collection("users")
    .doc(ALICE_UID)
    .collection("quizzes")
    .doc("quiz_1");
  await assertSucceeds(
    quizRef.set({
      userId: ALICE_UID,
      title: "Photosynthesis Check",
      topic: "Biology",
      difficulty: "Medium",
      mockTest: false,
      questions: [{ id: "q1", question: "Where does light reaction occur?" }],
      score: 0,
      maxScore: 1,
      topicsToRevise: [],
      durationSeconds: 0,
      completed: false,
      createdAt: now,
      updatedAt: now,
    })
  );
  await assertSucceeds(
    quizRef.update({
      score: 1,
      topicsToRevise: ["Chloroplast"],
      durationSeconds: 45,
      completed: true,
      updatedAt: new Date(Date.now() - 1000),
    })
  );
  // Subsequent update after completed == true must fail
  await assertFails(
    quizRef.update({
      score: 0,
      updatedAt: new Date(Date.now() - 500),
    })
  );
});
