/* global window, document, getComputedStyle */
import {test,expect} from '@playwright/test';
test.beforeEach(async ({page})=>{
  await page.clock.setFixedTime(new Date('2026-10-24T15:00:00Z'));
  await page.goto('/e2e/fixtures/patient-match.html');
  await page.getByRole('button',{name:'Match patient later',exact:true}).click();
});
for(const dateOfBirth of [null,'1980-02-03']) test(`a new patient may be confirmed with DOB ${dateOfBirth??'unknown'}`,async({page})=>{
  const dob=page.getByLabel('Date of birth (optional)',{exact:true});
  await expect(dob).not.toHaveAttribute('required');
  if(dateOfBirth) await dob.fill(dateOfBirth);
  await page.getByRole('button',{name:'Keep this as a new patient',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const requests=await page.evaluate(()=>window.matchLab.requests);
  expect(requests).toHaveLength(1);expect(requests[0].selection).toEqual({kind:'confirm_new',dateOfBirth});
});
test('same-name charts require an explicit choice after displaying both DOBs',async({page})=>{
  const choices=page.locator('.provider-match-result');await expect(choices).toHaveCount(2);
  await expect(choices.first()).toContainText('1980-01-02');await expect(choices.last()).toContainText('1985-03-04');
  expect(await page.evaluate(()=>window.matchLab.requests)).toHaveLength(0);
  await choices.last().click();
  expect(await page.evaluate(()=>window.matchLab.requests[0].selection)).toEqual({kind:'existing',patientRef:'patient_01j00000000000000000000002'});
});
test('matching can be canceled with entered DOB and no data change',async({page})=>{
  await page.getByLabel('Date of birth (optional)',{exact:true}).fill('1980-02-03');
  await page.getByRole('button',{name:'Match later',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.evaluate(()=>[window.matchLab.requests.length,window.matchLab.updated.length])).toEqual([0,0]);
});
test('an unconfirmed match retries exactly the retained selection and key',async({page})=>{
  await page.evaluate(()=>{window.matchLab.failNext=true;});
  await page.getByLabel('Date of birth (optional)',{exact:true}).fill('1980-02-03');
  await page.getByRole('button',{name:'Keep this as a new patient',exact:true}).click();
  await expect(page.getByText('The match isn’t confirmed yet. Your request is retained; try again to check it.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Match later',exact:true}).click();
  await page.getByRole('button',{name:'Match patient later',exact:true}).click();
  await page.getByRole('button',{name:'Try again',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const requests=await page.evaluate(()=>window.matchLab.requests);
  expect(requests).toHaveLength(2);expect(requests[0]).toEqual(requests[1]);
});
test('future DOB is rejected without replacing the selected synthetic identity',async({page})=>{
  await page.getByLabel('Date of birth (optional)',{exact:true}).fill('2099-01-01');
  await page.getByRole('button',{name:'Keep this as a new patient',exact:true}).click();
  await expect(page.getByText('Enter a valid date of birth from 1900 through today, or leave it blank.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.matchLab.requests)).toHaveLength(0);
});

test('opening on a narrow phone focuses the heading and keeps the native date field inside the dialog',async({page})=>{
  await page.setViewportSize({width:320,height:568});
  await expect(page.getByRole('heading',{name:'Match this patient'})).toBeFocused();
  const dialog=await page.getByRole('dialog').boundingBox();
  for(const input of await page.getByRole('dialog').locator('input').all()){
    const box=await input.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(dialog.x);
    expect(box.x+box.width).toBeLessThanOrEqual(dialog.x+dialog.width);
  }
  expect(await page.evaluate(()=>window.matchLab.requests)).toHaveLength(0);
});

async function openLongList(page, viewport) {
  await page.setViewportSize(viewport);
  await page.goto('/e2e/fixtures/patient-match.html?long-list');
  await page.getByRole('button', { name: 'Match patient later', exact: true }).click();
  await expect(page.locator('.provider-match-result')).toHaveCount(12);
}

async function expectPinnedActions(page) {
  const actions = ['Keep this as a new patient', 'Match later'];
  for (const name of actions) {
    const button = page.getByRole('button', { name, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    expect(await button.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
  expect(await page.getByRole('dialog').evaluate(node => node.scrollTop)).toBe(0);
}

for (const viewport of [
  { width: 390, height: 844 }, { width: 1440, height: 900 },
  { width: 390, height: 600 }, { width: 320, height: 568 }, { width: 844, height: 390 }, { width: 568, height: 320 },
]) {
  test(`patient choices and pinned actions at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await openLongList(page, viewport);
    const list = page.locator('[data-match-results]');
    const cards = list.getByRole('button');
    expect(await list.evaluate(node => node.scrollTop)).toBe(0);
    await expect(cards.first()).toBeInViewport({ ratio: 1 });
    await expect(cards.first().getByText('Match this patient')).toBeInViewport({ ratio: 1 });
    await expectPinnedActions(page);
    const footer = page.locator('.provider-match-actions');
    const initialFooter = await footer.boundingBox();
    const helper = page.getByText('Choose only after checking the patient’s details.', { exact: true });
    await expect(helper).toBeInViewport({ ratio: 1 });
    await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
    expect(await list.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    expect(await footer.boundingBox()).toEqual(initialFooter);
    await expect(helper).toBeInViewport({ ratio: 1 });
    await expectPinnedActions(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await page.evaluate(() => window.matchLab.requests)).toHaveLength(0);
  });
}

test('short phone search can be expanded and submitted with the actions pinned', async ({ page }) => {
  await openLongList(page, { width: 320, height: 568 });
  await page.getByText('Search by name or date of birth', { exact: true }).click();
  await page.getByLabel('Patient name or identifying details').fill('Synthetic');
  await page.getByRole('button', { name: 'Find patient' }).click();
  expect(await page.evaluate(() => window.matchLab.searches.at(-1).query)).toBe('Synthetic');
  await expectPinnedActions(page);
  await expect(page.locator('.provider-match-result').first()).toBeInViewport({ ratio: 1 });
});

test('a keyboard-sized visual viewport keeps confirmation reachable without changing the request',async({page})=>{
  await page.goto('/e2e/fixtures/patient-match.html?long-list');
  await page.setViewportSize({width:402,height:874});
  // Desktop browsers do not open a software keyboard. Project its independently
  // sized visual viewport while keeping the full layout viewport, as iOS does.
  await page.evaluate(()=>{
    const viewport=new EventTarget();
    Object.assign(viewport,{width:402,height:874,offsetLeft:0,offsetTop:0});
    Object.defineProperty(window,'visualViewport',{configurable:true,value:viewport});
  });
  await page.getByRole('button',{name:'Match patient later',exact:true}).click();
  const query = page.getByLabel('Patient name or identifying details');
  await query.focus();
  await page.evaluate(()=>{
    Object.assign(window.visualViewport,{height:360,offsetTop:48});
    window.visualViewport.dispatchEvent(new Event('resize'));
    window.visualViewport.dispatchEvent(new Event('scroll'));
  });
  const dialog=page.getByRole('dialog');
  const box=await dialog.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(64);
  expect(box.y+box.height).toBeLessThanOrEqual(392);
  await expect(query).toBeFocused();
  await expect(query).toBeInViewport({ratio:1});
  const confirm=page.getByRole('button',{name:'Keep this as a new patient',exact:true});
  const cards=page.locator('.provider-match-result');
  const name = cards.first().locator('strong');
  expect(await name.evaluate(node => node.clientHeight > parseFloat(getComputedStyle(node).lineHeight))).toBe(true);
  await expect(cards.first()).toBeInViewport({ratio:1});
  await expect(cards.first().getByText('Match this patient')).toBeInViewport({ratio:1});
  await expectPinnedActions(page);
  await page.locator('[data-match-results]').evaluate(node=>{node.scrollTop=node.scrollHeight;});
  await expect(cards.last()).toBeInViewport({ratio:1});
  await expectPinnedActions(page);
  const action=await confirm.boundingBox();
  expect(action.y).toBeGreaterThanOrEqual(box.y);
  expect(action.y+action.height).toBeLessThanOrEqual(box.y+box.height);
  expect(await confirm.evaluate(button=>{
    const r=button.getBoundingClientRect();return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  })).toBe(true);
  expect(await page.evaluate(()=>window.matchLab.requests)).toHaveLength(0);
  const detached=await dialog.elementHandle();
  const styleBeforeClose=await detached.getAttribute('style');
  await confirm.click();
  const requests=await page.evaluate(()=>window.matchLab.requests);
  expect(requests).toHaveLength(1);
  expect(requests[0].selection).toEqual({kind:'confirm_new',dateOfBirth:null});
  await expect(dialog).toHaveCount(0);
  await page.evaluate(()=>{
    Object.assign(window.visualViewport,{height:874,offsetTop:0});
    window.visualViewport.dispatchEvent(new Event('resize'));
    window.visualViewport.dispatchEvent(new Event('scroll'));
  });
  expect(await detached.getAttribute('style')).toBe(styleBeforeClose);
});
