const { connect, getPublicKey } = require("message-portal");

const alice =
  "portal.sk.v1.ed25519-mldsa65-x25519-mlkem768.7GIGkwMx45CPQR7DyBEklHMS0X7DTEyJZ7SjjJyM-lo";
const bob =
  "portal.sk.v1.ed25519-mldsa65-x25519-mlkem768.tSSHX7Pm0kW_I61RWkcsNra1pqkF25TF-d1Jy4DGRb0";

connect({
  privateKey: alice,
  onMessage: ({ from, payload }) =>
    Promise.resolve(console.log(`Bob (${from}) says`, payload)),
  onClose: () => {
    console.log("socket disconnected");
  },
}).then(({ send }) => {
  setInterval(() => {
    console.log("sending");
    send({
      to: getPublicKey(bob),
      payload: "hello from Alice.",
    }).then(() => {
      console.log("Bob has acked!");
    });
  }, 5000);
});
