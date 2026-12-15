const assert=require('node:assert/strict')
let js=require('fs').readFileSync('index.html','utf8').split('<script type="module">')[1].split('</script>')[0]
new Function(js)
eval(js.split('const el=id')[0]+js.slice(js.indexOf('const blank='),js.indexOf('function persist'))+js.slice(js.indexOf('function scene'),js.indexOf('function topo'))+`
let D;scene();const result=compute(D,0,50,10,1)
console.log(result.order,result.score,result.time);assert(result.score>0&&result.time<=50)
assert.equal(compute(D,0,1,10,1).score,0)
assert(exportTrack(D,result).includes('<trkpt'))
let l=lambert(47.25,.4);assert(gap(degrees(l),[47.25,.4])<1e-7)
let pairs=[[.1,.1,110,894],[.9,.9,910,94]]
let w=1000,pix=new Uint8ClampedArray(w*w*4).fill(255),roads=[]
for(let j=0;j<12;j++){
 let a=[50,80+70*j],b=[930,90+(j*5%12)*70];roads.push([a,b])
 for(let x=50;x<931;x++){let y=1000-Math.round(a[1]+(b[1]-a[1])*(x-50)/880);let i=(y*w+x)*4;pix.fill(0,i,i+3)}
}
let res=refine(pairs,roads,field(pix,w,w),w,w);console.log(res);assert(res.ok)
let f=fit(pairs,res.delta);assert(gap(f.world([.5,.5]),[500,500])<2);assert.throws(()=>fit([pairs[0],pairs[0]]))
console.log('OK')
`)

