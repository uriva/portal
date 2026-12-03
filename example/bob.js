const { connect, getPublicKey } = require("message-portal");

const alice =
  "portal.sk.v1.ed25519-mldsa65-x25519-mlkem768.7GIGkwMx45CPQR7DyBEklHMS0X7DTEyJZ7SjjJyM-lo";
const bob =
  "portal.sk.v1.ed25519-mldsa65-x25519-mlkem768.tSSHX7Pm0kW_I61RWkcsNra1pqkF25TF-d1Jy4DGRb0";

connect({
  privateKey: bob,
  onMessage: ({ from, payload }) =>
    Promise.resolve(console.log(`Alice (${from}) says`, payload)),
  onClose: () => {
    console.log("socket disconnected");
  },
}).then(({ send }) => {
  setInterval(() => {
    console.log("sending");
    send({
      to: getPublicKey(alice),
      payload: "hello from bob.",
    }).then(() => {
      console.log("Alice has acked!");
    });
  }, 5000);
});
