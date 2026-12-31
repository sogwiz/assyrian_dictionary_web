import PropTypes from 'prop-types';
import React, { Component } from 'react';
import { isSupporterUnlocked } from '../../utils/supporter';

// Global kill switch for all in-app ad slots (also re-enable the AdSense script
// tags in index.html and views/index.ejs if turning ads back on).
const ADS_ENABLED = false;

class GoogleAd extends Component {
  static propTypes = {
    client: PropTypes.string,
    slot: PropTypes.string,
    format: PropTypes.string,
    wrapperDivStyle: PropTypes.object
  }
  constructor(props) {
    super(props);
  }
  // This code is ran when the component mounts
  componentDidMount() {
    if (!ADS_ENABLED || isSupporterUnlocked()) return;
    (window.adsbygoogle = window.adsbygoogle || []).push({});
  }
  
  // an outer div for styling purposes
  // changed class to ClassName
  // changed style from string to an object

  render() {
    if (!ADS_ENABLED || isSupporterUnlocked()) return null;
    return (
      <div style={this.props.wrapperDivStyle} > 
        <ins className="adsbygoogle"  
          style={{'display': 'block'}}
          data-ad-client={this.props.client}
          data-ad-slot={this.props.slot}
          data-ad-format={this.props.format}>
        </ins>
      </div>
    );
  }
}
export default GoogleAd