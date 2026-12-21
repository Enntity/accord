// SPDX-License-Identifier: MIT
// execFile's kill timeout cannot reap a child sleeping in a kernel driver.
// Settle all readers together, but retain the slot until the real probe exits.
// Never publish a late reading as a new sample.
export function boundedProbe(probe,ms){
  let flight;
  return ()=>{
    if(flight)return flight;
    let timer;
    const actual=Promise.resolve().then(probe);
    const deadline=new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Object.assign(Error('probe timeout'),{killed:true})),ms);
    });
    flight=Promise.race([actual,deadline]);
    const done=()=>{clearTimeout(timer);flight=undefined;};
    actual.then(done,done);
    return flight;
  };
}
