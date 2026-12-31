const test = require('node:test');
const assert = require('node:assert/strict');
const sr = require('../server/services/shiprocketService');
const fulfillment = require('../server/services/fulfillmentService');
const ctrl = require('../server/controllers/fulfillmentController');

test('Controlled fulfillment quote and live manual channel contract', async t => {
  const originalEnv = {...process.env};
  Object.assign(process.env, {
    MARSHANS_SHIPROCKET_EMAIL:'mock@example.invalid',
    MARSHANS_SHIPROCKET_PASSWORD:'mock',
    MARSHANS_SHIPROCKET_PICKUP_PINCODE:'500090',
    MARSHANS_SHIPROCKET_PICKUP_LOCATION:'Primary',
    MARSHANS_SHIPROCKET_COMPANY_ID:'12694584',
    MARSHANS_SHIPROCKET_CHANNEL_ID:'13491252',
    MARSHANS_SHIPROCKET_BRAND_NAME:'THE MARSHANS',
    CHIPAKK_SHIPROCKET_ENABLED:'false'
  });
  let quoteRows = [], seen = [], channel = {id:13491252,name:'THE MARSHANS',status:'Active',base_channel_code:'CS',base_channel:{id:4,name:'MANUAL',code:'CS',description:'Manual channel',type:'Carts'}};
  const response = data => ({ok:true,status:200,json:async()=>data});
  sr.setShiprocketTransportForTest(async (url, opts) => {
    const u = String(url);
    if (u.includes('/auth/login')) return response({token:'mock',company_id:12694584});
    if (u.includes('/external/channels')) return response({data:[channel]});
    if (u.includes('/courier/serviceability/')) { seen.push(new URL(u)); return response({data:{available_courier_companies:quoteRows}}); }
    throw new Error('Unexpected mock API request: '+u);
  });
  const base={storeId:2,pickupPincode:'500090',pickupLocation:'Primary',deliveryPincode:'560001',weightGrams:3800,lengthCm:31.3,breadthCm:20,heightCm:19,declaredValueRupees:2200,isCod:false,settings:{}};
  const c=(id,freight,cod=1,charge=35)=>({courier_company_id:id,courier_name:'Mock '+id,freight_charge:freight,cod_charges:charge,cod});
  try {
    await t.test('accepts observed canonical CS + nested manual type, rejects conflicting/uncorroborated type',async()=>{
      const check=()=>sr.verifyChannelOwnership({storeId:2,channelId:13491252,sellerCompanyId:12694584,brandName:'THE MARSHANS'});
      assert.equal((await check()).verified,true);
      channel={...channel,type:'shopify'};
      assert.equal((await check()).verified,false);
      delete channel.type;
      channel={...channel,base_channel:{...channel.base_channel,name:'SHOPIFY'}};
      assert.equal((await check()).verified,false);
      channel={...channel,base_channel:{...channel.base_channel,name:'MANUAL',id:5}};
      assert.equal((await check()).verified,false);
      delete channel.base_channel;
      assert.equal((await check()).verified,false);
    });
    await t.test('actual physical quote with fresh PIN, dimensions, approved and blocked couriers',async()=>{
      quoteRows=[c(24,1),c(25,100),c(26,80)];
      const out=await fulfillment.selectCourierForShipment({...base,approvedCourierId:25,settings:{blocked_courier_ids:[24]}});
      assert.equal(out.ok,true);assert.equal(out.courier_id,25);assert.equal(out.freight_paise,10000);
      const q=seen.at(-1).searchParams;
      assert.equal(q.get('weight'),'3.8');assert.equal(q.get('length'),'32');assert.equal(q.get('breadth'),'20');assert.equal(q.get('height'),'19');assert.equal(q.get('pickup_postcode'),'500090');
      assert.equal((await fulfillment.selectCourierForShipment({...base,weightGrams:1001,approvedCourierId:25})).ok,true);
      assert.equal(seen.at(-1).searchParams.get('weight'),'1.01');
      assert.equal((await fulfillment.selectCourierForShipment({...base,pickupPincode:'500091'})).ok,false);
      assert.equal((await fulfillment.selectCourierForShipment({...base,approvedCourierId:24,settings:{blocked_courier_ids:[24]}})).ok,false);
      quoteRows=[c(25,125)];assert.equal((await fulfillment.selectCourierForShipment({...base,approvedCourierId:25})).freight_paise,12500);
    });
    await t.test('COD, invalid and missing charges fail closed; preferred-first never overrides eligibility',async()=>{
      quoteRows=[c(24,1,0,40),c(25,0),c(26,90,1,0),c(27,75,1,100),c(28,120,1,50)];
      const out=await fulfillment.selectCourierForShipment({...base,isCod:true,settings:{courier_selection_mode:'preferred_first',preferred_courier_ids:[24,28]}});
      assert.equal(out.courier_id,28);assert.equal(out.cod_paise,5000);assert.equal(out.freight_paise,12000);
      quoteRows=[c(25,0),c(26,'oops'),c(27,88,0),c(28,77,1,0)];
      assert.equal((await fulfillment.selectCourierForShipment({...base,isCod:true})).ok,false);
      quoteRows=[c(28,88),c(28,99)]; assert.equal((await fulfillment.selectCourierForShipment(base)).ok,false);
    });
    await t.test('actual admin controller forwards explicit requested courier and limit',async()=>{
      const orig=fulfillment.processFulfillmentJob;
      let request, body;
      fulfillment.processFulfillmentJob=async opts=>{request=opts;return {processed:false,code:'EXPLICIT_COURIER_APPROVAL_REQUIRED'}};
      try {
        await ctrl.runFulfillmentJobHandler({storeId:2,params:{jobId:'10'},body:{approved_courier_id:28,approved_max_charge_paise:19000},user:{uid:'mock'}},{status(){return this},json(o){body=o;return this}},e=>{throw e});
        assert.equal(request.storeId,2);assert.equal(request.jobId,10);assert.equal(request.approvedCourierId,28);assert.equal(request.approvedMaxChargePaise,19000);assert.ok(body);
      } finally { fulfillment.processFulfillmentJob=orig; }
    });
  } finally {sr.setShiprocketTransportForTest(null);sr.clearCaches();for(const k of Object.keys(process.env))if(!(k in originalEnv))delete process.env[k];Object.assign(process.env,originalEnv);}
});
