// FIX-146: where a share sends the browser, and where sign-in sends a person who came from one.
import { expect, it } from 'vitest'
import { sharedReceiptDestination } from '../utils/sharedReceipt'
import { signInReturnPath } from '../utils/signInReturn'

it.each([
  [{ handle: 'abc' }, '/share-target?share=abc'],
  [{ refused: 'signedOut' }, '/login?share=sign-in-required'],
  [{ refused: 'tooLarge' }, '/share-target?refused=tooLarge'],
  [{ refused: 'empty' }, '/share-target?refused=empty'],
  [{ refused: 'notKept' }, '/share-target?refused=notKept'],
])('sends %o to %s', (outcome, destination) => {
  expect(sharedReceiptDestination(outcome)).toBe(destination)
})

it('sends a signed-in person who was asked to sign in for a share to the share page, and others home', () => {
  expect(signInReturnPath('?share=sign-in-required')).toBe('/share-target?refused=notKept')
  expect(signInReturnPath('?share=anything-else')).toBe('/')
  expect(signInReturnPath('')).toBe('/')
})
