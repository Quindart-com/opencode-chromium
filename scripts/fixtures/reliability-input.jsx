import React, { useState } from "react";
import { createRoot } from "react-dom/client";

function ControlledInput() {
  const [value, setValue] = useState("old");
  return <><input id="controlled" value={value} onChange={event => setValue(event.target.value)} /><output>{value}</output></>;
}

createRoot(document.querySelector("#react")).render(<ControlledInput />);
